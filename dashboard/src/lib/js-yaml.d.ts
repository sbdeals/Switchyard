declare module "js-yaml" {
  interface Schema { extend(more: { implicit: unknown[] }): Schema }
  export const CORE_SCHEMA: Schema;
  export const types: { merge: unknown };
  export class Type { constructor(tag: string, options: { kind: "scalar"; resolve(text: string | null): boolean; construct(text: string): unknown }) }
  export const DEFAULT_SCHEMA: unknown;
  export function load(input: string, options?: { schema: unknown }): unknown;
  export const JSON_SCHEMA: unknown;
  export function dump(value: unknown, options?: { lineWidth?: number; noRefs?: boolean }): string;
}
