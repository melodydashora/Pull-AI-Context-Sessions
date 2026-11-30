// Checks configuration without logging secret values or changing schemas.
const required = ["DATABASE_URL", "SESSION_SECRET", "VAULT_ORIGIN", "VAULT_DATA_KEY_V1"];
const missing = required.filter((name) => !process.env[name]);
if (missing.length) {
  console.error(`Publishing configuration still required: ${missing.join(", ")}`);
  console.error(
    "Configure production secrets separately. This command does not publish or modify a database.",
  );
  process.exitCode = 1;
} else {
  console.log(
    "Production configuration names are present. Verify production values in Publishing settings before publishing.",
  );
}
