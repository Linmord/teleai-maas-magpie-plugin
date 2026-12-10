// The package's OpenCode 1.x plugins, as OpenCode 1.x and magpie's host load
// them: its plugin functions and nothing else. 1.x refuses a package whose
// exports include anything but plugins, and index.mjs also exports PROVIDER
// and _internal, so the entry is this file instead. OpenCode 2.x loads
// opencode2.mjs, which runs these.
export { default as TeleaiMaasPlugin } from "./index.mjs"
