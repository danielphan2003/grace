interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

export default function stripImportMetaEnv(context: { readonly mode: string }) {
  return {
    name: "grace-strip-import-meta-env",
    options(options: BuildOptions) {
      if (context.mode !== "development") return null;
      return {
        ...options,
        transform: {
          ...options.transform,
          define: { ...options.transform?.define, "import.meta.env": "undefined" },
        },
      };
    },
  };
}
