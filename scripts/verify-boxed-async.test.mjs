import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  blankRustLiterals,
  buildRootCallIndex,
  collectTestOnlyModuleFiles,
  findRootCallSites,
  isTestOnlyCfgExpr,
  isWholeFileTestOnly,
  parseAppStateFieldTypes,
  parseMiddleLayerFile,
  runBoxedAsyncCheck,
  stripTestOnlyItems,
} from "./verify-boxed-async.mjs"
import { stripRustComments } from "./verify-disk-io-guardrails.mjs"

function makeFakeReader(files) {
  return (rel) => {
    const key = rel.replace(/\\/g, "/")
    return Object.prototype.hasOwnProperty.call(files, key) ? files[key] : null
  }
}

test("blankRustLiterals preserves newlines and leaves Rust lifetimes intact", () => {
  const src = [
    "pub async fn foo<'a>(s: &'a str, u: &'_ str) -> &'a str {",
    '    let fake = "pub async fn bar() {}\nstill string";',
    '    let raw = r#"pub async fn baz() {}"#;',
    "    let ch = 'a';",
    "    let esc = '\\n';",
    "    let b = b'x';",
    "    s",
    "}",
  ].join("\n")

  const blanked = blankRustLiterals(src)
  assert.equal(blanked.split("\n").length, src.split("\n").length)
  assert.match(blanked, /<'a>\(s: &'a str, u: &'_ str\) -> &'a str/)
  assert.ok(!blanked.includes("pub async fn bar"))
  assert.ok(!blanked.includes("pub async fn baz"))
  assert.match(blanked, /let ch = ' ';/)
  assert.match(blanked, /let esc = '  ';/)
  assert.match(blanked, /let b = b' ';/)
})

test("test-only cfg stripping and sibling mod exclusions work", () => {
  assert.equal(isTestOnlyCfgExpr("cfg(test)"), true)
  assert.equal(isTestOnlyCfgExpr('cfg(feature = "test-utils")'), true)
  assert.equal(
    isTestOnlyCfgExpr('cfg(any(test, feature = "test-utils"))'),
    true
  )
  assert.equal(isTestOnlyCfgExpr("cfg(all(test, windows))"), true)
  assert.equal(isTestOnlyCfgExpr('cfg(feature = "tauri-runtime")'), false)
  assert.equal(isTestOnlyCfgExpr("cfg(any(test, unix))"), false)

  const src = [
    "#[cfg(test)]",
    "pub async fn test_only() {}",
    '#[cfg(any(feature = "test-utils", test))]',
    "pub async fn test_utils_only() {}",
    "#[cfg(all(test, windows))]",
    "pub async fn win_test_only() {}",
    "pub async fn prod_fn() {}",
  ].join("\n")

  const stripped = stripTestOnlyItems(stripRustComments(src))
  assert.ok(!stripped.includes("test_only"))
  assert.ok(!stripped.includes("test_utils_only"))
  assert.ok(!stripped.includes("win_test_only"))
  assert.ok(stripped.includes("prod_fn"))

  const wholeTestFile = "#![cfg(test)]\npub async fn nope() {}\n"
  assert.equal(isWholeFileTestOnly(wholeTestFile), true)
  assert.equal(
    parseMiddleLayerFile(wholeTestFile, "src-tauri/crates/codeg-core/src/t.rs")
      .isTestOnly,
    true
  )

  const inlineInnerCfg = [
    "pub async fn production() {}",
    "mod tests {",
    "    #![cfg(test)]",
    "    pub async fn test_helper() {}",
    "}",
    "pub async fn after_tests() {}",
  ].join("\n")
  assert.equal(isWholeFileTestOnly(inlineInnerCfg), false)
  const inlineParsed = parseMiddleLayerFile(
    inlineInnerCfg,
    "src-tauri/crates/codeg-core/src/mixed.rs"
  )
  assert.equal(inlineParsed.isTestOnly, false)
  assert.deepEqual(inlineParsed.functions.map((f) => f.name).sort(), [
    "after_tests",
    "production",
  ])

  const files = [
    "src-tauri/src/commands/mod.rs",
    "src-tauri/src/commands/conversations_manager_tests.rs",
    "src-tauri/src/commands/helper_tests/sub.rs",
    "src-tauri/src/commands/real.rs",
  ]
  const reader = makeFakeReader({
    "src-tauri/src/commands/mod.rs": [
      "#[cfg(test)]",
      "mod conversations_manager_tests;",
      '#[cfg(feature = "test-utils")]',
      "mod helper_tests;",
      "pub mod real;",
    ].join("\n"),
  })
  const excluded = collectTestOnlyModuleFiles(files, reader)
  assert.equal(
    excluded.has("src-tauri/src/commands/conversations_manager_tests.rs"),
    true
  )
  assert.equal(excluded.has("src-tauri/src/commands/helper_tests/sub.rs"), true)
  assert.equal(excluded.has("src-tauri/src/commands/real.rs"), false)
})

test("parseMiddleLayerFile matches codeg-macros eligibility and opt-out rules", () => {
  const src = [
    "pub async fn plain_ok() -> Result<(), String> { Ok(()) }",
    "pub async fn lifetime_ok<'a>(x: &'a str) -> String { x.to_string() }",
    "pub async fn generic_skip<T>(x: T) -> T { x }",
    "pub async fn const_generic_skip<const N: usize>() -> usize { N }",
    "pub async fn impl_arg_skip(x: impl Into<String>) -> String { x.into() }",
    "pub async fn impl_ret_skip() -> impl std::fmt::Debug { 1 }",
    "pub async fn elided_ret_skip(x: &str) -> &str { x }",
    "pub async fn cow_elided_skip(x: &str) -> std::borrow::Cow<'_, str> { todo!() }",
    "pub unsafe async fn unsafe_skip() {}",
    'pub extern "C" async fn extern_skip() {}',
    "// boxed_async: ignore tiny hot-loop helper",
    "pub async fn ignored_fn() {}",
    "pub trait MyTrait {",
    "    async fn trait_method_skip(&self);",
    "}",
    "impl MyTrait for Foo {",
    "    pub async fn trait_impl_skip(&self) {}",
    "}",
    "impl<T> GenericFoo<T> {",
    "    pub async fn generic_impl_skip(&self) {}",
    "}",
    "impl<'a> Foo<'a> {",
    "    pub async fn inherent_method(&self) {}",
    "    pub async fn inherent_assoc() {}",
    "    pub async fn nested_outer(&self) {",
    "        pub async fn local_inner() {}",
    "        local_inner().await;",
    "    }",
    "}",
    "#[cfg(test)]",
    "mod tests {",
    "    // boxed_async: ignore inside preceding test module",
    "    #[test]",
    "    fn dummy() {}",
    "}",
    "pub async fn after_test_mod() {}",
  ].join("\n")

  const parsed = parseMiddleLayerFile(
    src,
    "src-tauri/crates/codeg-core/src/demo.rs"
  )
  const names = parsed.functions.map((f) => f.name).sort()
  assert.deepEqual(names, [
    "after_test_mod",
    "ignored_fn",
    "inherent_assoc",
    "inherent_method",
    "lifetime_ok",
    "nested_outer",
    "plain_ok",
  ])
  const ignored = parsed.functions.find((f) => f.name === "ignored_fn")
  assert.equal(ignored.hasIgnoreComment, true)
  const afterTestMod = parsed.functions.find((f) => f.name === "after_test_mod")
  assert.equal(afterTestMod.hasIgnoreComment, false)
  const method = parsed.functions.find((f) => f.name === "inherent_method")
  assert.equal(method.kind, "method")
  assert.equal(method.ownerType, "Foo")
  const assoc = parsed.functions.find((f) => f.name === "inherent_assoc")
  assert.equal(assoc.kind, "assoc_fn")
  assert.equal(assoc.ownerType, "Foo")
})

test("parseMiddleLayerFile detects attribute placement errors and thin tauri wrappers", () => {
  const bad = [
    "#[codeg_macros::boxed_async]",
    '#[cfg_attr(feature = "tauri-runtime", tauri::command)]',
    "pub async fn wrong_order() {}",
  ].join("\n")
  const badParsed = parseMiddleLayerFile(
    bad,
    "src-tauri/crates/codeg-acp/src/commands/acp.rs"
  )
  assert.equal(badParsed.placementErrors.length, 1)

  const good = [
    "#[codeg_macros::boxed_async]",
    "pub async fn my_cmd_core() {}",
    "",
    "#[tauri::command]",
    "#[codeg_macros::boxed_async]",
    "pub async fn good_order() {}",
    "",
    '#[cfg_attr(feature = "tauri-runtime", tauri::command)]',
    "pub async fn my_cmd() {",
    "    my_cmd_core().await",
    "}",
    "",
    "#[tauri::command]",
    "pub async fn fat_cmd() {",
    "    let a = step1().await;",
    "    let b = step2(a).await;",
    "    Ok(b)",
    "}",
  ].join("\n")
  const goodParsed = parseMiddleLayerFile(
    good,
    "src-tauri/crates/codeg-acp/src/commands/acp.rs"
  )
  assert.equal(goodParsed.placementErrors.length, 0)
  const thin = goodParsed.functions.find((f) => f.name === "my_cmd")
  assert.equal(thin.isThinTauriWrapper, true)
  const fat = goodParsed.functions.find((f) => f.name === "fat_cmd")
  assert.equal(fat.isThinTauriWrapper, false)
})

test("root call index resolves qualified, aliased, imported, AppState fields, and avoids false positives", () => {
  const appStateSrc = [
    "pub struct AppState {",
    "    pub delegation_broker: Arc<DelegationBroker>,",
    "    pub computer_service: std::sync::OnceLock<Arc<crate::commands::computer::ComputerService>>,",
    "}",
  ].join("\n")
  const fields = parseAppStateFieldTypes(appStateSrc)
  assert.equal(fields.get("delegation_broker"), "DelegationBroker")
  assert.equal(fields.get("computer_service"), "ComputerService")

  const files = {
    "src-tauri/src/app_state.rs": appStateSrc,
    "src-tauri/src/lib.rs": "pub use acp::scratch_dir::scratch_sweep_task;\n",
    "src-tauri/src/invoke_handler.rs":
      "fn handler() { tauri::generate_handler![crate::commands::acp::fat_cmd] }",
    "src-tauri/src/web/handlers/demo.rs": [
      "use crate::commands::folders as fld;",
      "use crate::commands::extra::{explicit_fn, returned_fn, matched_fn};",
      "pub async fn same_name_handler() {",
      "    same_name_handler_core().await;",
      "    folders::direct_fn().await;",
      "    fld::aliased_fn().await;",
      "    explicit_fn().await;",
      "    match matched_fn().await { _ => {} }",
      "    crate::scratch_sweep_task().await;",
      "    state.delegation_broker.detach_child(1).await;",
      "    obj.set_keep_pages_alive(true).await;",
      "    return returned_fn().await;",
      "}",
    ].join("\n"),
  }
  const index = buildRootCallIndex(
    "/repo",
    makeFakeReader(files),
    Object.keys(files)
  )

  const makeCand = (overrides) => ({
    crate: "codeg-core",
    crateIdent: "codeg_core",
    relPath: "src-tauri/crates/codeg-core/src/commands/folders.rs",
    modulePath: ["commands", "folders"],
    moduleName: "folders",
    ancestorMods: ["commands"],
    modChain: [],
    kind: "fn",
    ownerType: null,
    name: "direct_fn",
    hasTauriCommand: false,
    isThinTauriWrapper: false,
    ...overrides,
  })

  assert.ok(
    findRootCallSites(makeCand({ name: "direct_fn" }), index).length > 0
  )
  assert.ok(
    findRootCallSites(makeCand({ name: "aliased_fn" }), index).length > 0
  )
  assert.ok(
    findRootCallSites(
      makeCand({
        moduleName: "extra",
        modulePath: ["commands", "extra"],
        name: "explicit_fn",
      }),
      index
    ).length > 0
  )
  assert.ok(
    findRootCallSites(
      makeCand({
        moduleName: "extra",
        modulePath: ["commands", "extra"],
        name: "returned_fn",
      }),
      index
    ).length > 0
  )
  assert.ok(
    findRootCallSites(
      makeCand({
        moduleName: "extra",
        modulePath: ["commands", "extra"],
        name: "matched_fn",
      }),
      index
    ).length > 0
  )
  assert.ok(
    findRootCallSites(
      makeCand({
        crate: "codeg-acp",
        crateIdent: "codeg_acp",
        moduleName: "acp",
        modulePath: ["commands", "acp"],
        name: "fat_cmd",
        hasTauriCommand: true,
        isThinTauriWrapper: false,
      }),
      index
    ).length > 0
  )
  assert.ok(
    findRootCallSites(
      makeCand({
        crate: "codeg-acp",
        crateIdent: "codeg_acp",
        kind: "method",
        ownerType: "DelegationBroker",
        name: "detach_child",
      }),
      index
    ).length > 0
  )
  assert.ok(
    findRootCallSites(
      makeCand({
        crate: "codeg-acp",
        crateIdent: "codeg_acp",
        moduleName: "scratch_dir",
        ancestorMods: ["acp"],
        modulePath: ["acp", "scratch_dir"],
        name: "scratch_sweep_task",
      }),
      index
    ).length > 0
  )
  // Same-name web handler definition must not false-positive
  assert.equal(
    findRootCallSites(makeCand({ name: "same_name_handler" }), index).length,
    0
  )
  // Free function must not match an unrelated method call of the same name
  assert.equal(
    findRootCallSites(
      makeCand({
        crate: "codeg-harness",
        crateIdent: "codeg_harness",
        moduleName: "transition",
        ancestorMods: ["harness", "extensions"],
        modulePath: ["harness", "extensions", "transition"],
        kind: "fn",
        name: "set_keep_pages_alive",
      }),
      index
    ).length,
    0
  )
})

test("inline inner cfg(test) in root callers and precise module-path/re-export matching", () => {
  const files = {
    "src-tauri/crates/codeg-core/src/lib.rs": "pub use beta::get;\n",
    "src-tauri/crates/codeg-acp/src/acp/mod.rs":
      "pub use idle_sweep::idle_sweep_task;\n",
    "src-tauri/src/caller_with_inline_tests.rs": [
      "use codeg_core::beta::get;",
      "use codeg_acp::alpha::cross_get;",
      "use crate::web::handlers::folders as h;",
      "pub async fn caller() {",
      "    folders::direct_fn().await;",
      "    get().await;",
      "    codeg_core::beta::get().await;",
      "    codeg_core::get().await;",
      "    cross_get().await;",
      "    h::handler_only().await;",
      "    crate::acp::idle_sweep_task().await;",
      "    crate::acp::other::idle_sweep_task().await;",
      "}",
      "mod tests {",
      "    #![cfg(test)]",
      "    fn t() {}",
      "}",
    ].join("\n"),
  }
  const index = buildRootCallIndex(
    "/repo",
    makeFakeReader(files),
    Object.keys(files)
  )

  const makeCand = (overrides) => ({
    crate: "codeg-core",
    crateIdent: "codeg_core",
    relPath: "src-tauri/crates/codeg-core/src/alpha.rs",
    modulePath: ["alpha"],
    moduleName: "alpha",
    ancestorMods: [],
    modChain: [],
    kind: "fn",
    ownerType: null,
    name: "get",
    hasTauriCommand: false,
    isThinTauriWrapper: false,
    ...overrides,
  })

  // Root file with inline mod tests { #![cfg(test)] } is still parsed
  assert.ok(
    findRootCallSites(
      makeCand({
        relPath: "src-tauri/crates/codeg-core/src/commands/folders.rs",
        modulePath: ["commands", "folders"],
        moduleName: "folders",
        ancestorMods: ["commands"],
        name: "direct_fn",
      }),
      index
    ).length > 0
  )

  // Importing codeg_core::beta::get or calling codeg_core::get (re-exporting beta::get)
  // must NOT match unrelated codeg_core::alpha::get
  assert.equal(findRootCallSites(makeCand({}), index).length, 0)
  assert.ok(
    findRootCallSites(
      makeCand({
        relPath: "src-tauri/crates/codeg-core/src/beta.rs",
        modulePath: ["beta"],
        moduleName: "beta",
      }),
      index
    ).length > 0
  )

  // Cross-crate import codeg_acp::alpha::cross_get must not match codeg_core::alpha::cross_get
  assert.equal(
    findRootCallSites(makeCand({ name: "cross_get" }), index).length,
    0
  )

  // Alias expanding to crate::web::handlers::folders must be rejected
  assert.equal(
    findRootCallSites(
      makeCand({
        relPath: "src-tauri/crates/codeg-core/src/commands/folders.rs",
        modulePath: ["commands", "folders"],
        moduleName: "folders",
        ancestorMods: ["commands"],
        name: "handler_only",
      }),
      index
    ).length,
    0
  )

  // Verified ancestor re-export matches crate::acp::idle_sweep_task
  assert.ok(
    findRootCallSites(
      makeCand({
        crate: "codeg-acp",
        crateIdent: "codeg_acp",
        relPath: "src-tauri/crates/codeg-acp/src/acp/idle_sweep.rs",
        modulePath: ["acp", "idle_sweep"],
        moduleName: "idle_sweep",
        ancestorMods: ["acp"],
        name: "idle_sweep_task",
      }),
      index
    ).length > 0
  )

  // Unrelated sibling module call crate::acp::other::idle_sweep_task does NOT match
  const onlyOtherFiles = {
    "src-tauri/crates/codeg-acp/src/acp/mod.rs":
      "pub use idle_sweep::idle_sweep_task;\n",
    "src-tauri/src/other_caller.rs":
      "pub async fn go() { crate::acp::other::idle_sweep_task().await; }\n",
  }
  const otherIndex = buildRootCallIndex(
    "/repo",
    makeFakeReader(onlyOtherFiles),
    Object.keys(onlyOtherFiles)
  )
  assert.equal(
    findRootCallSites(
      makeCand({
        crate: "codeg-acp",
        crateIdent: "codeg_acp",
        relPath: "src-tauri/crates/codeg-acp/src/acp/idle_sweep.rs",
        modulePath: ["acp", "idle_sweep"],
        moduleName: "idle_sweep",
        ancestorMods: ["acp"],
        name: "idle_sweep_task",
      }),
      otherIndex
    ).length,
    0
  )
})

test("end-to-end git repo handles added, removed-attr, legacy, renamed, and untracked files", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codeg-boxed-async-"))
  const git = (args) =>
    execFileSync("git", args, {
      cwd: tmp,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
  const write = (rel, content) => {
    const full = path.join(tmp, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, "utf8")
  }

  try {
    git(["init"])
    git(["config", "user.name", "Test"])
    git(["config", "user.email", "test@example.com"])

    write(
      "src-tauri/crates/codeg-core/src/svc.rs",
      [
        "pub async fn legacy_unboxed() {}",
        "#[codeg_macros::boxed_async]",
        "pub async fn was_boxed() {}",
      ].join("\n")
    )
    write(
      "src-tauri/crates/codeg-core/src/old_mod.rs",
      "pub async fn moved_legacy() {}\n"
    )
    write(
      "src-tauri/src/caller.rs",
      [
        "pub async fn run() {",
        "    svc::legacy_unboxed().await;",
        "    svc::was_boxed().await;",
        "    svc::brand_new().await;",
        "    new_mod::moved_legacy().await;",
        "    untracked_mod::untracked_fn().await;",
        "}",
      ].join("\n")
    )
    git(["add", "."])
    git(["commit", "-m", "base"])

    // Rename old_mod.rs -> new_mod.rs (legacy_unboxed stays untouched, moved_legacy is renamed)
    git([
      "mv",
      "src-tauri/crates/codeg-core/src/old_mod.rs",
      "src-tauri/crates/codeg-core/src/new_mod.rs",
    ])
    // Edit svc.rs: remove #[boxed_async] from was_boxed, add brand_new
    write(
      "src-tauri/crates/codeg-core/src/svc.rs",
      [
        "pub async fn legacy_unboxed() {}",
        "pub async fn was_boxed() {}",
        "pub async fn brand_new() {}",
      ].join("\n")
    )
    // Add an untracked middle-layer file
    write(
      "src-tauri/crates/codeg-core/src/untracked_mod.rs",
      "pub async fn untracked_fn() {}\n"
    )

    const result = runBoxedAsyncCheck({ rootDir: tmp, baseRef: "HEAD" })
    assert.equal(result.ok, false)
    const flagged = result.missingBoxed.map((m) => m.name).sort()
    assert.deepEqual(flagged, ["brand_new", "untracked_fn", "was_boxed"])

    // --no-diff skips diff findings
    const noDiff = runBoxedAsyncCheck({
      rootDir: tmp,
      baseRef: "HEAD",
      noDiff: true,
    })
    assert.equal(noDiff.ok, true)
    assert.equal(noDiff.missingBoxed.length, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("inaccessible method owners cannot match unrelated root calls", () => {
  const src = [
    "impl Host { pub async fn run(mut self, inbox: Inbox) {} }",
    "pub(super) struct Host { inbox: Inbox }",
    "impl other::Host { pub async fn qualified(&self) {} }",
    "mod remote {",
    "  pub struct Host { value: u32 }",
    "  impl Host { pub async fn run(&self) {} }",
    "}",
    "pub async fn run() {}",
  ].join("\n")
  const parsed = parseMiddleLayerFile(
    src,
    "src-tauri/crates/codeg-core/src/engine.rs"
  )
  assert.deepEqual(
    parsed.functions.map((fn) => fn.key),
    ["method:Host::qualified", "method:Host:remote:run", "fn:::run"]
  )
})
