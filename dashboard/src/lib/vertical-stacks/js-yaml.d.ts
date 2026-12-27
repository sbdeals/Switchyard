import "js-yaml";

declare module "js-yaml" {
  export function dump(input: unknown, options?: {
    noRefs?: boolean;
    lineWidth?: number;
  }): string;
}
