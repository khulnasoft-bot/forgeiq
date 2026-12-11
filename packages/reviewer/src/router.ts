import type { ReviewModelProvider, ReviewProviderInput, ReviewSpecialist } from "./types.js";

export interface ReviewModelRoutes {
  default: ReviewModelProvider;
  specialists?: Partial<Record<ReviewSpecialist, ReviewModelProvider>>;
}

/** Routes each specialist pass to an optional dedicated model/provider. */
export class ReviewModelRouter implements ReviewModelProvider {
  readonly name = "forgeiq-model-router";
  private readonly defaultProvider: ReviewModelProvider;
  private readonly specialistProviders: Partial<Record<ReviewSpecialist, ReviewModelProvider>>;

  constructor(routes: ReviewModelRoutes) {
    this.defaultProvider = routes.default;
    this.specialistProviders = routes.specialists ?? {};
  }

  review(input: ReviewProviderInput): Promise<unknown> {
    const provider = this.specialistProviders[input.specialist] ?? this.defaultProvider;
    return provider.review(input);
  }
}
