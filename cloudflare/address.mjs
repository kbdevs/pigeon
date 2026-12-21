export function validEmail(value) {
  return typeof value === "string" && value.length <= 320 &&
    /^[^\s@<>(),;:\\"\[\]\x00-\x1f\x7f]+@[^\s@<>(),;:\\"\[\]\x00-\x1f\x7f]+\.[^\s@<>(),;:\\"\[\]\x00-\x1f\x7f]+$/u.test(value)
}
