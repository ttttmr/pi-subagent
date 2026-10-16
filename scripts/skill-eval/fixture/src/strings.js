export function slugify(text) {
  return text.trim().replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function titleCase(text) {
  return text.split(" ").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}
