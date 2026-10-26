# Task 1 — IAM policy documents

JSON để owner review và thêm vào identity triển khai lab của account `955075461109`. Các file không chứa credentials và chưa được áp dụng lên AWS. Đây là identity policies, không phải trust policies hoặc permissions boundaries.

## Bộ bổ sung cho role hiện tại

Profile `auction-lab` hiện dùng `arn:aws:iam::955075461109:role/S003InventoryReadOnly`. Các policy dưới bổ sung quyền ghi; sau khi gắn, role đó không còn chỉ đọc. Nếu muốn giữ đúng chức năng inventory, owner có thể chọn một role bootstrap riêng; bộ này không tự tạo role, sửa trust hoặc cấp quyền assume-role.

| File / tên customer-managed policy | Mục đích | Gắn lúc nào |
| --- | --- | --- |
| AuctionLabFreePlanRead.json | Đọc Free plan/credits tại us-east-1 | Task 1 |
| AuctionLabBudgetManage.json | View/Modify hai budget được chỉ định | Task 1 nếu cần tạo/sửa budget |
| AuctionLabNetworkProvision.json | Describe mạng, tạo tagged resources và cấu hình networking tại Singapore | Task 1 |
| AuctionLabNetworkTeardownOptional.json | Xóa network có tags lab, không có quyền xóa workload/data | Chỉ khi owner duyệt teardown |
| AuctionLabRemoteLoginOptional.json | Cho phép aws login --remote tại Singapore | Tùy chọn; không cần khi login local đã hoạt động |

Các quyền `ce:GetCostAndUsage`/`ce:GetCostForecast` và login localhost đã nằm trong inline policies của role hiện tại nên không lặp lại ở bộ này. Nếu dùng identity khác, kiểm tra/cấp quyền đọc chi phí và login tương ứng; một IAM user's policies không tự truyền sang role khi assume-role.

## Cách thêm qua Console

1. Owner/admin mở IAM → Policies → Create policy → JSON.
2. Copy toàn bộ một file JSON, review findings trong policy editor rồi tạo customer-managed policy mang tên file (bỏ `.json`). Làm lần lượt với những file được duyệt.
3. IAM → Roles → S003InventoryReadOnly → Add permissions → Attach policies, chọn các customer-managed policies vừa tạo. Nếu chọn role bootstrap khác, gắn đúng role đó và cấu hình login/assume-role riêng.
4. Giữ nguyên inline policies đang có. Không dán identity policy vào tab Trust relationships; không tự cấp cho role quyền sửa chính policies của nó.
5. Sau khi quyền có hiệu lực, dùng CLI xác minh identity/Free plan và kiểm tra quyền EC2 bằng dry-run trước khi provisioning đã được duyệt. Nếu vẫn denied, xem policy evaluation/session policies/explicit deny, không mở rộng thành AdministratorAccess.

Dùng customer-managed policies giúp tách quyền theo giai đoạn và tránh cộng thêm toàn bộ JSON vào giới hạn tổng inline policies của role. Không cần access key để thêm các policy này qua Console.

## Giới hạn và các điểm cần review

- Free Tier GetAccountPlanState yêu cầu `Resource: "*"` vì service không hỗ trợ resource ARN; policy chỉ Allow action đọc đó tại `us-east-1`, không Allow UpgradeAccountPlan.
- BudgetManage scope đúng hai ARN: budget hiện có `S003-Dev-Monthly-USD30` và tên dự kiến trong plan `auction-lab-monthly`. Không phải yêu cầu tạo cả hai; kiểm tra/tái sử dụng budget hiện có trước. Có thể bỏ ARN không dùng sau khi chốt. `budgets:ModifyBudget` cũng cho phép DeleteBudget, DeleteNotification và DeleteSubscriber; đây là quyền gộp của AWS, không thể coi là chỉ create/update.
- NetworkProvision có metadata reads trên `Resource: "*"` ở Singapore. Các write actions scope account/region và chỉ năm loại tài nguyên mạng; creation yêu cầu Project=auction, Environment=lab, ManagedBy=aws-cli, Name=auction-lab-*.
- Quyền parent VPC tách khỏi resource mới: CreateSubnet/CreateRouteTable/CreateSecurityGroup phải được phép trên VPC có tags lab và trên resource con có request tags. Không áp dụng một điều kiện RequestTag cho mọi resource trong request.
- CreateTags chỉ dùng trong năm create actions đã liệt kê, chỉ cho năm tag keys trong Task 1. Không có quyền tag lại tài nguyên bất kỳ để biến nó thành tài nguyên lab hoặc gỡ tags.
- Cấu hình và teardown áp dụng trên tài nguyên có tags Project/Environment/ManagedBy phù hợp, không phải ràng buộc một VPC ID duy nhất. Nếu account đã có tài nguyên khác cùng tags, chúng cũng có thể thuộc phạm vi. Khi có inventory, owner có thể thu hẹp ARNs theo IDs thực trước teardown.
- Policy không enforce budget amount, số VPC/subnet/SG, CIDR/ports/rule peers, thời lượng phiên hoặc owner approval. Các điều kiện này phải kiểm tra trong runbook trước thao tác. Không có Allow tạo NAT/EIP/interface endpoint, compute, RDS, ECS hoặc IAM resources.
- SG rules được quản lý theo group qua IpPermissions như runbook; bộ này không thêm quyền sửa/xóa theo security-group-rule ID hoặc tagging SG rules. Giữ cách gọi trong plan; đổi API cần review quyền.
- Optional teardown dựa trên NetworkProvision để đọc dependencies và revoke SG rules. IAM permission không thay thế phê duyệt exact IDs/dữ liệu trước khi xóa; không tự chạy teardown sau khi attach.
- Optional remote login chỉ bổ sung client remote; giữ policy localhost hiện có. Thêm policy login không chứng minh mọi lỗi HTTP 400 đều do quyền.
- Đây là Allow policies, không phải explicit-deny guardrail. Quyền khác được gắn vào identity vẫn có thể mở rộng phạm vi; permissions boundary/session policy/explicit deny vẫn có thể chặn bộ này.

## Kiểm chứng

Đã kiểm tra offline: cả năm file parse JSON thành công, đúng schema cơ bản/account/region, dưới giới hạn 6.144 ký tự không tính whitespace cho mỗi customer-managed policy; policy networking bao phủ actions Task 1, tách RequestTag/ResourceTag và không chứa resource-delete actions. Đã đối chiếu cấu trúc resource/condition với AWS Service Authorization Reference. Chưa chạy AWS policy validation/simulation hoặc kiểm tra live sau attach; không khẳng định đã provision được chỉ từ kiểm tra offline.

## Nguồn

- [AWS EC2 actions/resources/condition keys](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ec2.html)
- [AWS: Tagging khi tạo EC2 resource](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/supported-iam-actions-tagging.html)
- [AWS Budgets actions](https://docs.aws.amazon.com/service-authorization/latest/reference/list_budgets.html)
- [AWS Free Tier actions](https://docs.aws.amazon.com/service-authorization/latest/reference/list_freetier.html)
- [AWS CLI console login](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sign-in.html)
