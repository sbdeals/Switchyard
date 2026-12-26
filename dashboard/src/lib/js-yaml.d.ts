declare module "js-yaml" {
  export const DEFAULT_SCHEMA: unknown;
  export function load(input: string, options?: { schema: unknown }): unknown;
  export const JSON_SCHEMA: unknown;
  export function dump(value: unknown, options?: { lineWidth?: number; noRefs?: boolean }): string;
}
