/** Dokploy's rule for the password of a new account, since 0.31.13. Also the form's `pattern`. */
export const PASSWORD_PATTERN = String.raw`(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}`;

export const PASSWORD_HINT =
  "Use at least 8 characters, including a capital letter, a small letter, a number and a special character.";
