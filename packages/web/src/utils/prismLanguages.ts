/**
 * Prism and the grammars code blocks use, in the order they must run.
 *
 * The grammar files are scripts that write to the global Prism and import nothing, so a bundler
 * sees no reason to run them after the core. Imported one by one beside it they ended up in one
 * chunk where they could run first ("Prism is not defined"): the chunk failed, main.tsx's
 * stale-shell recovery reloaded the tab, and code blocks stayed plain. Static imports in one module
 * fix the order: the core (which sets window.Prism) first, then c, jsx and typescript before cpp
 * and tsx, which extend them.
 */
import Prism from "prismjs";
import "prismjs/components/prism-c.js";
import "prismjs/components/prism-python.js";
import "prismjs/components/prism-bash.js";
import "prismjs/components/prism-json.js";
import "prismjs/components/prism-yaml.js";
import "prismjs/components/prism-sql.js";
import "prismjs/components/prism-markdown.js";
import "prismjs/components/prism-rust.js";
import "prismjs/components/prism-go.js";
import "prismjs/components/prism-jsx.js";
import "prismjs/components/prism-typescript.js";
import "prismjs/components/prism-diff.js";
import "prismjs/components/prism-docker.js";
import "prismjs/components/prism-markup.js";
import "prismjs/components/prism-css.js";
import "prismjs/components/prism-cpp.js";
import "prismjs/components/prism-tsx.js";

export default Prism;
