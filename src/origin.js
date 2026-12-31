// Non-browser clients may omit Origin. Browsers must use the exact origin
// serving this request, even while two Custom Domains point to the same Worker.
export function isAllowedOrigin(origin, requestOrigin) {
  return !origin || origin === requestOrigin;
}
