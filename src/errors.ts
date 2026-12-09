/** A bad argument: Kotlin's `require` (IllegalArgumentException). Its message is for the LLM. */
export class ArgumentError extends Error {
  override name = "ArgumentError";
}

/** Throws [ArgumentError] with [message] unless [condition] holds. */
export function require(condition: unknown, message: string | (() => string)): asserts condition {
  if (!condition) throw new ArgumentError(typeof message === "function" ? message() : message);
}

/** Thrown while the user has not signed in yet; its message is for the LLM. */
export class SignInRequired extends Error {
  override name = "SignInRequired";
}
