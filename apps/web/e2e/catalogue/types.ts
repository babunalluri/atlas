/**
 * The use-case catalogue: every case the suite must cover, module by module.
 *
 * A test covers a case by putting its id in square brackets in the title:
 *   test("[WINGS-003] a member opens a wing dashboard", ...)
 *
 * When a module is `done`, every one of its cases needs at least one passing
 * test, or the coverage guard fails the run. Modules not done yet are listed as
 * pending; E2E_STRICT=1 fails while any module is still pending.
 */
export type UseCase = {
  id: string;
  title: string;
};

export type CatalogueModule = {
  key: string;
  title: string;
  done: boolean;
  cases: UseCase[];
};

export function defineModule(module: CatalogueModule): CatalogueModule {
  for (const useCase of module.cases) {
    if (!/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d{3}$/.test(useCase.id)) {
      throw new Error(`Bad use-case id ${useCase.id} in ${module.key}`);
    }
  }
  return module;
}

/** Use-case ids named in a test title. */
export function caseIdsIn(title: string): string[] {
  return [...title.matchAll(/\[([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d{3})\]/g)].map((m) => m[1]);
}
