// Set at build time (scripts/build.sh: --define VALL_VERSION); "dev" when run from source.
declare const VALL_VERSION: string | undefined;
export const VERSION: string = typeof VALL_VERSION === "string" ? VALL_VERSION : "dev";
