"use client";

import { useCallback, useEffect, useState } from "react";

import {
  resolveAuthPanelCapabilities,
  resolveAuthPanelState,
  type AuthPanelState,
} from "./auth-panel-state";

type CsrfResponse = { csrfToken: string };
type LogoutResponse = { providerLogoutUrl: string };
type StepUpResponse = { authorizationUrl: string };
type TotpSetup = { secretCode: string; otpauthUri: string };

function isCsrfResponse(value: unknown): value is CsrfResponse {
  return Boolean(
    value &&
      typeof value === "object" &&
      "csrfToken" in value &&
      typeof value.csrfToken === "string",
  );
}

function isLogoutResponse(value: unknown): value is LogoutResponse {
  return Boolean(
    value &&
      typeof value === "object" &&
      "providerLogoutUrl" in value &&
      typeof value.providerLogoutUrl === "string",
  );
}

function isStepUpResponse(value: unknown): value is StepUpResponse {
  if (!value || typeof value !== 'object' || !('authorizationUrl' in value) ||
      typeof value.authorizationUrl !== 'string') return false;
  try {
    const url = new URL(value.authorizationUrl);
    return url.protocol === 'https:' &&
      /^[-a-z0-9]+\.auth\.[a-z0-9-]+\.amazoncognito\.com$/.test(url.hostname) &&
      url.pathname === '/oauth2/authorize' && !url.username && !url.password && !url.hash &&
      url.searchParams.get('response_type') === 'code' &&
      url.searchParams.get('code_challenge_method') === 'S256' &&
      url.searchParams.get('acr_values') === 'urn:cognito:loa:4';
  } catch {
    return false;
  }
}

export function AuthPanel() {
  const [state, setState] = useState<AuthPanelState>({ kind: "loading" });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [totpSetup, setTotpSetup] = useState<TotpSetup | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [totpMessage, setTotpMessage] = useState<string | null>(null);

  const loadSession = useCallback(async (): Promise<AuthPanelState> => {
    try {
      const response = await fetch("/api/auth/session", {
        cache: "no-store",
        credentials: "same-origin",
      });
      const value = response.status === 200 ? await response.json() : undefined;
      return resolveAuthPanelState(response.status, value);
    } catch {
      return resolveAuthPanelState(503);
    }
  }, []);

  const refresh = useCallback(async () => {
    setState({ kind: "loading" });
    setState(await loadSession());
  }, [loadSession]);

  useEffect(() => {
    let active = true;
    void loadSession().then((nextState) => {
      if (active) setState(nextState);
    });
    return () => {
      active = false;
    };
  }, [loadSession]);

  const logout = async () => {
    setIsSubmitting(true);
    try {
      const csrfResponse = await fetch("/api/auth/csrf", {
        cache: "no-store",
        credentials: "same-origin",
      });
      const csrf = csrfResponse.ok ? await csrfResponse.json() : undefined;
      if (!isCsrfResponse(csrf)) throw new Error("Invalid CSRF response");

      const response = await fetch("/api/auth/logout", {
        method: "POST",
        cache: "no-store",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": csrf.csrfToken,
        },
        body: JSON.stringify({ scope: "CURRENT" }),
      });
      const result = response.status === 202 ? await response.json() : undefined;
      if (!isLogoutResponse(result)) throw new Error("Invalid logout response");
      window.location.assign(result.providerLogoutUrl);
    } catch {
      setState({
        kind: "unavailable",
        message: "Đăng xuất chưa hoàn tất. Phiên không được coi là đã thu hồi.",
      });
      setIsSubmitting(false);
    }
  };

  const stepUp = async () => {
    setIsSubmitting(true);
    try {
      const csrfResponse = await fetch('/api/auth/csrf', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const csrf = csrfResponse.ok ? await csrfResponse.json() : undefined;
      if (!isCsrfResponse(csrf)) throw new Error('Invalid CSRF response');

      const response = await fetch('/api/auth/step-up', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
          'x-csrf-token': csrf.csrfToken,
        },
      });
      const result = response.status === 200 ? await response.json() : undefined;
      if (!isStepUpResponse(result)) throw new Error('Invalid step-up response');
      window.location.assign(result.authorizationUrl);
    } catch {
      setState({
        kind: 'unavailable',
        message: 'Chưa thể bắt đầu xác minh MFA. Hãy thử lại sau.',
      });
      setIsSubmitting(false);
    }
  };

  const csrfToken = async () => {
    const response = await fetch('/api/auth/csrf', { cache: 'no-store', credentials: 'same-origin' });
    const value = response.ok ? await response.json() : undefined;
    if (!isCsrfResponse(value)) throw new Error('Invalid CSRF response');
    return value.csrfToken;
  };

  const beginTotp = async () => {
    setIsSubmitting(true);
    setTotpMessage(null);
    try {
      const csrf = await csrfToken();
      const response = await fetch('/api/auth/mfa/totp', { method: 'POST', cache: 'no-store',
        credentials: 'same-origin', headers: { 'x-csrf-token': csrf } });
      const value: unknown = response.status === 201 ? await response.json() : undefined;
      if (!value || typeof value !== 'object' || !('secretCode' in value) || typeof value.secretCode !== 'string' ||
          !('otpauthUri' in value) || typeof value.otpauthUri !== 'string') throw new Error('Invalid TOTP setup');
      setTotpSetup({ secretCode: value.secretCode, otpauthUri: value.otpauthUri });
      setTotpMessage('Thêm khóa vào ứng dụng xác thực, sau đó nhập mã 6 số để hoàn tất.');
    } catch {
      setTotpMessage('Chưa thể bắt đầu thiết lập MFA. Nếu đã thiết lập, hãy dùng nút xác minh lại.');
    } finally { setIsSubmitting(false); }
  };

  const verifyTotp = async () => {
    setIsSubmitting(true);
    try {
      const csrf = await csrfToken();
      const response = await fetch('/api/auth/mfa/totp/verify', { method: 'POST', cache: 'no-store',
        credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ userCode: totpCode }) });
      if (response.status !== 200) throw new Error('TOTP verification failed');
      setTotpSetup(null);
      setTotpCode('');
      setTotpMessage('MFA đã được thiết lập. Bây giờ bạn có thể xác minh lại bằng MFA.');
    } catch { setTotpMessage('Mã không hợp lệ hoặc đã hết hạn. Hãy nhập mã mới từ ứng dụng xác thực.'); }
    finally { setIsSubmitting(false); }
  };

  if (state.kind === "loading") {
    return <p className="text-sm theme-muted">Đang kiểm tra phiên đăng nhập…</p>;
  }

  if (state.kind === "anonymous") {
    return (
      <div className="space-y-3">
        <p className="text-sm theme-muted">{state.message}</p>
        <form action="/api/auth/login" method="post">
          <button
            type="submit"
            className="theme-button-primary rounded-full px-5 py-3 text-sm font-semibold transition"
          >
            Đăng nhập
          </button>
        </form>
      </div>
    );
  }

  if (state.kind === "unavailable") {
    return (
      <div className="space-y-3" role="status">
        <p className="text-sm theme-muted">{state.message}</p>
        <button
          type="button"
          onClick={() => void refresh()}
          className="theme-button-secondary rounded-full px-4 py-2 text-sm font-semibold transition"
        >
          Thử lại
        </button>
      </div>
    );
  }

  const capabilities = resolveAuthPanelCapabilities(state);

  return (
    <div className="space-y-3">
      <p className="text-sm theme-muted">
        Đã đăng nhập · {state.emailVerified ? "Email đã xác minh" : "Email chưa xác minh"}
        {state.sessionKind === "PRIVILEGED" ? " · Phiên đặc quyền" : ""}
      </p>
      {capabilities.canEnrollTotp || capabilities.canStartStepUp ? (
        <div className="space-y-3">
          {capabilities.canEnrollTotp ? (
            <>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => void beginTotp()}
                className="theme-button-secondary rounded-full px-4 py-2 text-sm font-semibold transition disabled:cursor-wait disabled:opacity-60"
              >
                Thiết lập MFA
              </button>
              {totpSetup ? (
                <div className="space-y-2 rounded-xl border border-theme-line p-3">
                  <p className="text-sm theme-muted">Khóa thiết lập (chỉ hiển thị trong lần này):</p>
                  <code className="block break-all text-sm">{totpSetup.secretCode}</code>
                  <a className="text-sm underline" href={totpSetup.otpauthUri}>
                    Mở trong ứng dụng xác thực
                  </a>
                  <input
                    aria-label="Mã xác thực 6 số"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={totpCode}
                    onChange={(event) =>
                      setTotpCode(event.target.value.replace(/\D/g, '').slice(0, 6))
                    }
                    className="block w-full rounded-lg border px-3 py-2"
                  />
                  <button
                    type="button"
                    disabled={isSubmitting || !/^\d{6}$/.test(totpCode)}
                    onClick={() => void verifyTotp()}
                    className="theme-button-primary rounded-full px-4 py-2 text-sm font-semibold disabled:opacity-60"
                  >
                    Xác nhận mã MFA
                  </button>
                </div>
              ) : null}
              {totpMessage ? (
                <p className="text-sm theme-muted" role="status">
                  {totpMessage}
                </p>
              ) : null}
            </>
          ) : null}
          {capabilities.canStartStepUp ? (
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => void stepUp()}
              className="theme-button-secondary rounded-full px-4 py-2 text-sm font-semibold transition disabled:cursor-wait disabled:opacity-60"
            >
              {isSubmitting ? 'Đang chuyển tới xác minh…' : 'Xác minh lại bằng MFA'}
            </button>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        disabled={isSubmitting}
        onClick={() => void logout()}
        className="theme-button-secondary rounded-full px-4 py-2 text-sm font-semibold transition disabled:cursor-wait disabled:opacity-60"
      >
        {isSubmitting ? "Đang đăng xuất…" : "Đăng xuất"}
      </button>
    </div>
  );
}
