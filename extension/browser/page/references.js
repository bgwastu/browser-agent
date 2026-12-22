/** A ref line's role and name, without its state: `button "Save"`. */
function identity(rest) {
  return /^\S+ "(?:[^"\\]|\\.)*"(?: hint="(?:[^"\\]|\\.)*")?/.exec(rest)?.[0] ?? rest;
}

export { identity };
