function loadPlugin(mod, opts) {
  const fn =
    typeof mod === "function"
      ? mod
      : mod && typeof mod.default === "function"
        ? mod.default
        : null;
  if (!fn) return null;
  return opts !== undefined ? fn(opts) : fn;
}

module.exports = {
  plugins: [
    loadPlugin(require("postcss-combine-media-query")),
    loadPlugin(require("postcss-combine-duplicated-selectors"), {
      removeDuplicatedProperties: true,
      keepCascade: false,
    }),
    loadPlugin(require("cssnano"), {
      preset: require("cssnano/presets/lite"),
      options: {
        discardComments: { removeAll: true },
      },
    }),
  ].filter(Boolean),
};
