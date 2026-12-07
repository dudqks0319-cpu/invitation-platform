# 초대장 저장·결제 검증 변경

## 적용 순서

1. `/api/invitations/save`와 변경된 웹 편집기·모바일 앱을 배포한다. 웹은 기존 Supabase 쿠키, 앱은 access token을 사용한다.
2. 별도 테스트 DB에서 `supabase/schema.sql` 또는 기존 DB용 `supabase/migrations/20261207000000_guard_invitation_publish_fields.sql`을 적용한다.
3. 테스트 DB에서 `supabase/tests/invitation-write-guards.sql`을 실행한다. 테스트는 트랜잭션 안에서 합성 사용자를 만들고 마지막에 rollback한다.
4. 일반 사용자 초안 저장, 무료 발행, 결제한 초대장의 공개 상태 수정이 성공하고, 직접 Supabase 호출로 공개 상태·유료 스냅샷을 변경하면 거절되는지 확인한다.
5. 확인 후 운영 DB에 같은 migration을 적용한다. migration은 기존 초대장·결제 데이터를 지우거나 다시 작성하지 않는다.

DB 보호를 적용한 뒤에는 과거 앱의 직접 `published` 저장이 거절된다. 모바일 업데이트와 보호 적용을 함께 진행해야 한다. 일반 소유자의 직접 초안 저장과 소유자 삭제는 유지된다.

## TestFlight 검증

Apple 거래는 서버에서 production을 먼저 조회하고, 거래가 없다는 404 응답일 때 sandbox를 조회한다. 앱 빌드의 `__DEV__` 또는 클라이언트가 전달한 environment 값은 결제 환경 판단에 사용하지 않는다.

기본 설정은 production 결제만 발행에 사용한다. TestFlight 검증이 필요한 서버에서는 다음 두 설정을 모두 지정한다.

```dotenv
APPLE_ALLOW_SANDBOX_PURCHASES=true
APPLE_SANDBOX_TEST_USER_IDS=승인한_Supabase_사용자_UUID_1,승인한_Supabase_사용자_UUID_2
```

허용 목록은 실제 테스트 담당자의 Supabase Auth 사용자 ID로 구성한다. 비어 있는 목록 또는 플래그가 false인 상태에서는 sandbox 발행을 거절한다. 가능하면 테스트 배포·테스트 DB에만 설정하며, 검증을 끝낸 사용자 ID는 제거한다. 고객 전체를 허용하는 wildcard는 지원하지 않는다. Sandbox 결제의 provider order key는 production과 분리된다.

검증 체크:

- [ ] TestFlight 구매 → 서버 sandbox 조회 → 허용된 테스트 계정의 발행 → finishTransaction까지 완료된다.
- [ ] 허용되지 않은 계정은 같은 sandbox 검증 결과여도 403이고 결제·발행 기록이 만들어지지 않는다.
- [ ] Apple 응답에 revocationDate 또는 revocationReason이 있으면 검증을 거부한다.
- [ ] DB에 refunded/refund_pending 등 유효하지 않은 결제 상태가 있으면 같은 거래로 발행을 복구하지 않는다.

이 변경은 거래를 다시 검증할 때의 환불·철회 거부를 구현한다. 이미 공개된 초대장의 이후 환불을 자동 반영하는 App Store Server Notifications 연결은 별도 운영 작업이며, 이 패치가 실제 스토어 설정이나 웹훅 배포를 수행하지는 않는다.

## 회귀 검증

기존 Vitest 환경에서 다음 파일을 실행한다.

```sh
npx vitest run lib/payments/apple-store.test.ts lib/payments/store-environment.test.ts lib/supabase/request-user.test.ts app/api/invitations/save/route.test.ts app/api/payments/store/verify/route.test.ts app/api/payments/free-publish/route.test.ts apps/mobile/lib/invitations.test.ts apps/mobile/lib/payments/store-verification.test.ts
```

실제 기기에서 무료/유료 발행과 재저장까지 확인한 뒤 배포한다. SQL 테스트는 운영 DB가 아닌 별도 테스트 DB에서 실행한다.
