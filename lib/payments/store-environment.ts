export function isAppleSandboxUserAllowed(userId: string) {
  if (process.env.APPLE_ALLOW_SANDBOX_PURCHASES !== "true") return false;
  const users = (process.env.APPLE_SANDBOX_TEST_USER_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return users.includes(userId);
}

export function isAppleEnvironmentAllowed(environment: unknown, userId: string) {
  return environment === "production" ||
    (environment === "sandbox" && isAppleSandboxUserAllowed(userId));
}
