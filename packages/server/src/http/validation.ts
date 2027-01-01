/** For text that is stored or looked up. PostgreSQL text cannot hold a NUL; the others garble lists and terminals. */
export const hasNoControlCharacters = (s: string): boolean => !/\p{Cc}/u.test(s);

export const NO_CONTROL_CHARACTERS = 'must not contain control characters';
