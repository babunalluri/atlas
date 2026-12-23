import {
  Component,
  createContext,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
} from "react";

import { navigate, useRawPathname, useSearchParams } from "@/lib/router/location";
import { buildRoutes, matchPath, type RouteMatch } from "@/lib/router/match";
import { isNotFound, isRedirect } from "@/lib/router/signals";

export type PageProps<P extends Record<string, string> = Record<string, string>> = {
  params: P;
  searchParams: URLSearchParams;
};

export type LayoutProps<P extends Record<string, string> = Record<string, string>> = {
  params: P;
  children: ReactNode;
};

// Route modules have differing props; each is typed where it is rendered.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyComponent = ComponentType<any>;
type Module = { default: AnyComponent };
type Loader = () => Promise<Module>;

const ROOT = "/src/routes/";

function collect(files: Record<string, Loader>, name: string): Map<string, Loader> {
  const map = new Map<string, Loader>();
  for (const [file, load] of Object.entries(files)) {
    const dir = file.slice(ROOT.length, -`/${name}`.length);
    map.set(file === `${ROOT}${name}` ? "" : dir, load);
  }
  return map;
}

const pageLoaders = collect(import.meta.glob<Module>("/src/routes/**/page.tsx"), "page.tsx");
const layoutLoaders = collect(
  import.meta.glob<Module>("/src/routes/**/layout.tsx"),
  "layout.tsx",
);
const loadingLoaders = collect(
  import.meta.glob<Module>("/src/routes/**/loading.tsx"),
  "loading.tsx",
);

const routes = buildRoutes(
  [...pageLoaders.keys()],
  [...layoutLoaders.keys()],
  [...loadingLoaders.keys()],
);

const lazyCache = new Map<Loader, LazyExoticComponent<AnyComponent>>();

function lazyOf<P>(loader: Loader): ComponentType<P> {
  let component = lazyCache.get(loader);
  if (!component) {
    component = lazy(loader);
    lazyCache.set(loader, component);
  }
  return component as ComponentType<P>;
}

const RouteContext = createContext<RouteMatch | null>(null);

/** Parameters of the current route, e.g. `{ locale, teamId }`. */
export function useParams<P extends Record<string, string> = Record<string, string>>(): P {
  return (useContext(RouteContext)?.params ?? {}) as P;
}

/** Turns thrown `notFound()` / `redirect()` signals into UI or navigation. */
class RouteBoundary extends Component<
  { resetKey: string; notFound: ReactNode; children: ReactNode },
  { error: unknown; key: string }
> {
  state = { error: null as unknown, key: this.props.resetKey };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  static getDerivedStateFromProps(
    props: { resetKey: string },
    state: { error: unknown; key: string },
  ) {
    return props.resetKey !== state.key ? { error: null, key: props.resetKey } : null;
  }

  componentDidCatch(error: unknown) {
    if (isRedirect(error)) navigate(error.href, { replace: error.replace });
  }

  render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    if (isRedirect(error)) return null;
    if (isNotFound(error)) return this.props.notFound;
    return <RouteError error={error} />;
  }
}

function RouteError({ error }: { error: unknown }) {
  const message = error instanceof Error ? error.message : "Something went wrong";
  return (
    <main className="mx-auto max-w-xl px-6 py-16 text-center">
      <h1 className="text-lg font-semibold text-ink">This page could not load</h1>
      <p className="mt-2 text-sm text-slate-muted">{message}</p>
      <button
        type="button"
        className="mt-6 rounded-md border border-line px-3 py-1.5 text-sm"
        onClick={() => window.location.reload()}
      >
        Reload
      </button>
    </main>
  );
}

export function DefaultNotFound() {
  return (
    <main className="mx-auto max-w-xl px-6 py-24 text-center">
      <p className="text-5xl font-semibold text-ink">404</p>
      <p className="mt-3 text-sm text-slate-muted">This page does not exist.</p>
      <a className="mt-6 inline-block text-sm text-accent underline" href="/">
        Go home
      </a>
    </main>
  );
}

/**
 * Renders the matched page inside its layouts. `resolve` may rewrite or
 * redirect a pathname before matching (locale prefixes, legacy links).
 */
export function RouterView({
  resolve,
  notFound = <DefaultNotFound />,
}: {
  resolve?: (pathname: string, search: string) => string | null;
  notFound?: ReactNode;
}) {
  const pathname = useRawPathname();
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  const redirect = resolve?.(pathname, search) ?? null;

  useEffect(() => {
    if (!redirect) return;
    // Keep the #fragment: emailed sign-in links carry their token there.
    const hash = redirect.includes("#") ? "" : window.location.hash;
    navigate(redirect + hash, { replace: true, scroll: !hash });
  }, [redirect]);

  const match = useMemo(() => matchPath(routes, pathname), [pathname]);
  if (redirect) return null;
  if (!match) return <>{notFound}</>;

  const Page = lazyOf<PageProps>(pageLoaders.get(match.route.dir)!);
  const loading = match.route.loading;
  const Loading = loading === null ? null : lazyOf<object>(loadingLoaders.get(loading)!);
  let element: ReactNode = (
    <RouteBoundary resetKey={pathname} notFound={notFound}>
      <Suspense fallback={Loading ? <Loading /> : null}>
        <Page key={pathname} params={match.params} searchParams={searchParams} />
      </Suspense>
    </RouteBoundary>
  );
  for (const dir of [...match.route.layouts].reverse()) {
    const Layout = lazyOf<LayoutProps>(layoutLoaders.get(dir)!);
    element = <Layout params={match.params}>{element}</Layout>;
  }
  return (
    <RouteContext.Provider value={match}>
      <RouteBoundary resetKey={pathname} notFound={notFound}>
        <Suspense fallback={null}>{element}</Suspense>
      </RouteBoundary>
    </RouteContext.Provider>
  );
}
