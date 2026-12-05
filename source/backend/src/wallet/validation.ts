/** Matches the wallet name validation in the Rust store. */
export function validateWalletName(name: string): void {
  if (name.length < 1 || name.length > 64 || /[^A-Za-z0-9_.-]/.test(name) || name === "." || name === "..") {
    throw new Error("Wallet name must be 1-64 letters, digits, '-', '_' or '.' and cannot be '.' or '..'.");
  }
}

export function validatePin(pin: string): void {
  if (pin.length !== 4 || /[^0-9]/.test(pin)) throw new Error("PIN must be exactly 4 digits (0-9).");
}
