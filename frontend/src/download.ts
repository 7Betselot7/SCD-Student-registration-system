/**
 * Shared blob-save helper for authenticated downloads (documents, report
 * exports): create an object URL, trigger the browser's download with the
 * server-provided filename, then revoke the URL.
 */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
