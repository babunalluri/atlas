/**
 * `notFound()` and `redirect()` can be called while rendering or inside a data
 * loader. They throw a signal that the route boundary (or `Loaded`) turns into
 * the not-found page or a navigation.
 */

export class NotFoundSignal extends Error {
  constructor() {
    super("Not found");
    this.name = "NotFoundSignal";
  }
}

export class RedirectSignal extends Error {
  readonly href: string;
  readonly replace: boolean;

  constructor(href: string, replace = true) {
    super(`Redirect to ${href}`);
    this.name = "RedirectSignal";
    this.href = href;
    this.replace = replace;
  }
}

export function notFound(): never {
  throw new NotFoundSignal();
}

/** Redirect to an already-complete path (locale included). */
export function redirectTo(href: string): never {
  throw new RedirectSignal(href);
}

export function isNotFound(error: unknown): error is NotFoundSignal {
  return error instanceof NotFoundSignal;
}

export function isRedirect(error: unknown): error is RedirectSignal {
  return error instanceof RedirectSignal;
}
