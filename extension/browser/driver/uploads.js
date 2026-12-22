import { cdp, evaluate, worldOf, CDP_TIMEOUT_MS } from "./debugger.js";
import { ensureActive, running, staleRef } from "./control.js";
import { findRef, pageRoots, putFiles, fieldKind } from "../page.js";
function base64Of(bytes) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}
/** A file's name, type and base64 content, from a URL or from data. */
async function fileContent(file, allowed, signal) {
  if (typeof file.url === "string" && file.url !== "") {
    if (!/^https?:/i.test(file.url) || !allowed({ url: file.url }))
      throw Error("Use an HTTP(S) file URL outside the console");
    const response = await fetch(file.url, {
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    }).catch((error) => {
      throw new Error(`Could not download ${file.url}: ${error.message}`);
    });
    if (!response.ok) throw new Error(`Fetching ${file.url} answered ${response.status}.`);
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 5 * 1024 * 1024) {
        await reader.cancel();
        throw Error("Download exceeds 5 MiB");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    const fromUrl =
      decodeURIComponent(new URL(response.url || file.url).pathname.split("/").pop() ?? "") || "file";
    return {
      name: file.name || fromUrl,
      type: file.mime_type || response.headers.get("content-type")?.split(";")[0] || "",
      data: base64Of(bytes),
    };
  }
  if (typeof file.data === "string" && file.data !== "") {
    return {
      name: file.name || "file",
      type: file.mime_type || "",
      data: file.data.replace(/^data:[^,]*,/, ""),
    };
  }
  throw new Error("Each file needs a path, url or data.");
}

/** Gives a file input files by their paths on the browser's computer, as if picked in the file dialog. */
async function setFilePaths(tabId, ref, paths) {
  // Only looks the element up, so it can run twice.
  const lookup = {
    expression: `(() => { const findRef = ${findRef.toString()}; const pageRoots = ${pageRoots.toString()}; return findRef(${JSON.stringify(ref)}); })()`,
    contextId: (await worldOf(tabId)).contextId,
  };
  const response = await cdp(tabId, "Runtime.evaluate", lookup, CDP_TIMEOUT_MS, true);
  const objectId = response.result.objectId;
  if (objectId === undefined) throw staleRef(ref);
  await cdp(tabId, "DOM.setFileInputFiles", { files: paths, objectId });
}
export async function upload(tabId, ref, files, allowed) {
  const field = await evaluate(tabId, fieldKind, ref);
  if (!field.found) throw staleRef(ref);
  const paths = files.filter((file) => typeof file.path === "string" && file.path !== "");
  if (paths.length > 0) {
    if (paths.length !== files.length)
      throw new Error("Pass every file by path, or none: paths and url/data cannot be mixed.");
    if (field.kind !== "file")
      throw new Error(
        `Ref ${ref} is not a file input: paths only go to a file input. Pass url or data to drop files on it instead.`,
      );
    await setFilePaths(
      tabId,
      ref,
      paths.map((file) => file.path),
    );
    return { files: paths.map((file) => file.path.split(/[\\/]/).pop()), dropped: false };
  }
  const contents = [];
  let encoded = 0;
  for (const file of files) {
    ensureActive(tabId);
    const item = await fileContent(file, allowed, running.get(tabId).signal);
    encoded += item.data.length;
    if (encoded > 7500000) throw Error("Upload too large");
    contents.push(item);
  }
  const result = await evaluate(tabId, putFiles, { ref, files: contents });
  if (!result.found) throw staleRef(ref);
  return { files: result.names, dropped: !result.input };
}
