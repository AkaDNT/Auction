# syntax=docker/dockerfile:1.7
FROM public.ecr.aws/amazonlinux/amazonlinux@sha256:158a9044f9dc0777f098b76c8b54346f6ed4560b9a6a416dec7a5ba3bc483af4

# Package pin is independent of the version printed by the executable.
ARG EMULATOR_PACKAGE_VERSION=1.0.385
RUN curl --fail --silent --show-error --location --max-time 120 \
      "https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/aws-emulator-${EMULATOR_PACKAGE_VERSION}-1-x86_64.rpm" -o /tmp/emulator.rpm \
    && curl --fail --silent --show-error --location --max-time 30 \
      "https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/aws-emulator-${EMULATOR_PACKAGE_VERSION}-1-x86_64.rpm.sig" -o /tmp/emulator.rpm.sig \
    && curl --fail --silent --show-error --location --max-time 30 \
      https://downloads.aws.com/keys/gpg/current.asc -o /tmp/aws-publishing.asc \
    && gpg --batch --no-autostart --import /tmp/aws-publishing.asc \
    && gpg --batch --with-colons --fingerprint ssm-publishing@amazon.com \
      | grep -q '^fpr:::::::::98BCF336A3BE53B734E967C52E5BF49BD940F624:' \
    && gpg --batch --verify /tmp/emulator.rpm.sig /tmp/emulator.rpm \
    && echo '2b2b5031e559d74c7a4154b11056be3a57716a177cd796cf058eebd91a6870d7  /tmp/emulator.rpm' | sha256sum -c - \
    && rpm -i /tmp/emulator.rpm \
    && mkdir -p /home/emulator \
    && chown 1000:1000 /home/emulator
USER 1000:1000
ENV HOME=/home/emulator EMULATOR_TELEMETRY=off
EXPOSE 9297
ENTRYPOINT ["aws-emulator", "-b", "0.0.0.0"]
CMD ["-p", "9297", "--telemetry", "off", "--idle-timeout", "120"]
