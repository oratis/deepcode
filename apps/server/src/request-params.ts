// Reading request parameters. Shared by the server and by the parts of it that
// only some hosts pass in, so those need nothing else from ./server.ts.

export class RequestValidationError extends Error {}

export function requiredString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new RequestValidationError(`${key} is required`);
  }
  return value;
}

export function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  return params[key] === undefined ? undefined : requiredString(params, key);
}

export function requiredId(params: Record<string, unknown>, key: string): string {
  const value = requiredString(params, key);
  if (value.length > 200 || !/^[a-zA-Z0-9._-]+$/.test(value)) {
    throw new RequestValidationError(`${key} is invalid`);
  }
  return value;
}
