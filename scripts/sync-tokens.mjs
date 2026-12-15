import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DESIGN_PATH = path.join(ROOT, "DESIGN.md");
const OUTPUT_PATH = path.join(ROOT, "tokens.css");

const CSS_PREFIX = {
  colors: "color",
  spacing: "spacing",
  rounded: "rounded",
};

const PROP_MAP = {
  fontFamily: "font-family",
  fontSize: "font-size",
  fontWeight: "font-weight",
  lineHeight: "line-height",
  letterSpacing: "letter-spacing",
  textTransform: "text-transform",
  fontFeature: "font-feature-settings",
  backgroundColor: "background",
  textColor: "color",
  rounded: "border-radius",
  borderRadius: "border-radius",
  boxShadow: "box-shadow",
};

function stripQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    throw new Error("DESIGN.md is missing YAML frontmatter");
  }

  const data = {};
  let section = null;
  let item = null;

  for (const rawLine of match[1].split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;

    const top = rawLine.match(/^([a-z]+):\s*(.*)$/);
    if (top) {
      section = top[1];
      item = null;
      if (!top[2]) data[section] = {};
      continue;
    }

    const level2 = rawLine.match(/^  ([a-z0-9-]+):\s*(.*)$/);
    if (level2 && section) {
      const [, key, val] = level2;
      if (val) {
        data[section][key] = stripQuotes(val);
        item = null;
      } else {
        item = key;
        data[section][item] = {};
      }
      continue;
    }

    const level3 = rawLine.match(/^    ([a-zA-Z0-9-]+):\s*(.+)$/);
    if (level3 && section && item) {
      data[section][item][level3[1]] = stripQuotes(level3[2]);
    }
  }

  return data;
}

function resolveRefs(value) {
  return value.replace(/\{([a-z]+)\.([a-z0-9-]+)\}/g, (full, sec, key) => {
    if (sec === "motion") return `var(--motion-${key}-duration) var(--motion-${key}-easing)`;
    const prefix = CSS_PREFIX[sec] ?? sec;
    return `var(--${prefix}-${key})`;
  });
}

function generateCss(data) {
  const lines = [":root {"];

  for (const [section, prefix] of Object.entries(CSS_PREFIX)) {
    for (const [key, val] of Object.entries(data[section] ?? {})) {
      if (val === "xxx") continue;
      lines.push(`  --${prefix}-${key}: ${val};`);
    }
  }

  for (const [role, props] of Object.entries(data.typography ?? {})) {
    for (const [prop, val] of Object.entries(props)) {
      const cssProp = PROP_MAP[prop] ?? prop;
      lines.push(`  --type-${role}-${cssProp}: ${val};`);
    }
  }

  for (const [name, props] of Object.entries(data.motion ?? {})) {
    if (props.duration) lines.push(`  --motion-${name}-duration: ${props.duration};`);
    if (props.timingFunction) lines.push(`  --motion-${name}-easing: ${props.timingFunction};`);
  }

  // Any other frontmatter section becomes plain :root tokens
  // (--<section>-<key>), so shared values like the subtle border live in
  // DESIGN.md instead of hand-owned CSS. Ref bars ({colors.x}, {spacing.x},
  // {motion.x}) resolve like everywhere else.
  for (const [section, props] of Object.entries(data)) {
    if (
      ["version", "name", "description", "colors", "spacing", "rounded",
        "typography", "motion", "components"].includes(section) ||
      typeof props !== "object" ||
      props === null
    ) continue;
    for (const [key, val] of Object.entries(props)) {
      if (typeof val === "object" || val === "xxx") continue;
      lines.push(`  --${section}-${key}: ${resolveRefs(val)};`);
    }
  }

  lines.push("}", "");

  for (const [name, props] of Object.entries(data.components ?? {})) {
    lines.push(`.ui-${name} {`);
    for (const [prop, val] of Object.entries(props)) {
      if (prop === "typography") {
        const roleMatch = val.match(/^\{typography\.([a-z0-9-]+)\}$/);
        if (roleMatch) {
          const role = roleMatch[1];
          for (const tProp of Object.keys(data.typography?.[role] ?? {})) {
            const cssProp = PROP_MAP[tProp] ?? tProp;
            lines.push(`  ${cssProp}: var(--type-${role}-${cssProp});`);
          }
        }
        continue;
      }
      const cssProp = PROP_MAP[prop] ?? prop;
      lines.push(`  ${cssProp}: ${resolveRefs(val)};`);
    }
    lines.push("}", "");
  }

  // Wrap in @layer tokens: this file used to be unlayered, and unlayered
  // author CSS beats ALL layered rules — so .ui-panel/.ui-button padding and
  // label casing in here silently overrode the component layers in panel.css
  // (console-pill padding, mode-tab casing, icon-button padding, ...).
  // The tokens layer is declared weakest, which restores the intended order.
  const body = lines.map((l) => (l ? `  ${l}` : l));
  return [
    "/* Generated from DESIGN.md by scripts/sync-tokens.mjs — do not edit by hand. */",
    "",
    "@layer tokens {",
    ...body,
    "}",
    "",
  ].join("\n");
}

const markdown = fs.readFileSync(DESIGN_PATH, "utf8");
const data = parseFrontmatter(markdown);
const css = generateCss(data);
fs.writeFileSync(OUTPUT_PATH, css, "utf8");
console.log(`Wrote ${path.relative(ROOT, OUTPUT_PATH)} (${css.split("\n").length} lines)`);
