export async function browserFilePayload(file: File) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const hex = (digest: ArrayBuffer) => Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
  const sha256 = hex(await crypto.subtle.digest("SHA-256", buffer));
  const nameHash = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(file.name)));
  let binary = "";
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return {
    filename: file.name, byteSize: file.size, sha256, contentBase64: btoa(binary),
    idempotencyKey: `browser:${nameHash}:${sha256}`,
  };
}
