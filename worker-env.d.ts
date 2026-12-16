interface Error {
  status?: number;
  diagnostics?: Record<string, unknown> | null;
  retryAfterSeconds?: number;
  retryAfterMs?: number;
  freedomDiagnosticSid?: string;
  headers?: Headers;
  code?: string | number;
}

interface Env {
  AUTH_EDGE_LIMITER_REQUIRED?: string;
  AUTH_EDGE_RATE_LIMITER?: {
    limit: (options: {key: string}) => Promise<{success: boolean}>;
  };
  ALLOWED_ORIGINS?: string;
  ALLOW_LOCAL_DEV_ORIGINS?: string;
  AWS_KMS_KEY_ARN?: string;
  AWS_KMS_REGION?: string;
  AWS_ROLESANYWHERE_CERTIFICATE?: string;
  AWS_ROLESANYWHERE_CERTIFICATE_CHAIN?: string;
  AWS_ROLESANYWHERE_PRIVATE_KEY?: string;
  AWS_ROLESANYWHERE_PROFILE_ARN?: string;
  AWS_ROLESANYWHERE_ROLE_ARN?: string;
  AWS_ROLESANYWHERE_TRUST_ANCHOR_ARN?: string;
  DEPLOYMENT_SHA?: string;
  FINNHUB_API_KEY?: string;
  FINNHUB_KEY?: string;
  FREEDOM_LOGIN?: string;
  FREEDOM_PASSWORD?: string;
  FREEDOM_PRIVATE_KEY?: string;
  FREEDOM_PUBLIC_KEY?: string;
  GATEWAY_SECRET?: string;
  GEMINI_API_KEY?: string;
  GEMINI_KEY?: string;
  GOOGLE_API_KEY?: string;
  TENANT_INTERNAL_AUTH_SECRET?: string;
  TWELVEDATA_KEY?: string;
  TWELVE_KEY?: string;
}
