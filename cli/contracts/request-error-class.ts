/** 401 and 403 are auth refusals and cannot be declared as business refusals. */
export function authRefusalStatus(status: number): boolean {
  return status === 401 || status === 403
}
