import { compressImageToDataUri } from "./image";

/**
 * Utilitários de upload compartilhados (anexos de Tarefas e fotos).
 *
 * Limite de ~3 MB por arquivo: os uploads viajam como data URI (base64)
 * até a função serverless, cujo corpo máximo é 4,5 MB — o base64 ocupa
 * ~33% a mais que o arquivo. Imagens são comprimidas antes (ver image.ts),
 * então o limite só pesa de verdade em vídeos e PDFs.
 */
export const MAX_RAW_UPLOAD_BYTES = 3 * 1024 * 1024;

/** "document" = PDF; "file" = documentos de trabalho (CSV, Excel, Markdown, Jupyter). */
export type UploadKind = "image" | "video" | "document" | "file";

/**
 * Extensão → MIME aceito pelo backend. Navegadores costumam mandar MIME vazio ou genérico
 * para CSV/MD/IPYNB, então a extensão decide e o data URI é normalizado antes do envio.
 */
export const WORK_FILE_TYPES: Record<string, { mime: string; label: string }> = {
  csv: { mime: "text/csv", label: "CSV" },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", label: "Excel" },
  xls: { mime: "application/vnd.ms-excel", label: "Excel" },
  md: { mime: "text/markdown", label: "Markdown" },
  markdown: { mime: "text/markdown", label: "Markdown" },
  ipynb: { mime: "application/x-ipynb+json", label: "Jupyter" },
};

export const extOf = (name: string | null | undefined) => (name ?? "").toLowerCase().split(".").pop() ?? "";

/** Accept do input de anexos de tarefa: imagens, PDF e documentos de trabalho. */
export const TASK_ATTACHMENT_ACCEPT = ["image/*", "application/pdf", ".pdf", ...Object.keys(WORK_FILE_TYPES).map((e) => `.${e}`)].join(",");

export function uploadKindOf(file: File): UploadKind | null {
  if (file.type.startsWith("image/")) return "image";
  if (file.type.startsWith("video/")) return "video";
  if (file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf")) return "document";
  if (WORK_FILE_TYPES[extOf(file.name)]) return "file";
  return null;
}

/** Rótulo curto do tipo de documento (PDF, CSV, Excel, Markdown, Jupyter) pelo MIME ou nome. */
export function docTypeLabel(mime: string | null | undefined, name?: string | null): string {
  if (mime === "application/pdf" || extOf(name) === "pdf") return "PDF";
  const byExt = WORK_FILE_TYPES[extOf(name)];
  if (byExt) return byExt.label;
  const byMime = Object.values(WORK_FILE_TYPES).find((t) => t.mime === mime);
  return byMime?.label ?? "Documento";
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readAsDataUri(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Não foi possível ler o arquivo."));
    reader.readAsDataURL(file);
  });
}

/**
 * Prepara um arquivo para upload: imagem é comprimida; vídeo/PDF são lidos
 * como estão, respeitando o teto de tamanho. Lança Error com mensagem em
 * PT-BR pronta para exibir ao usuário.
 */
export async function prepareUpload(
  file: File,
  allowed: UploadKind[]
): Promise<{ dataUri: string; kind: UploadKind; fileName: string }> {
  const kind = uploadKindOf(file);
  if (!kind || !allowed.includes(kind)) {
    throw new Error(`"${file.name}" não é um formato aceito aqui.`);
  }
  if (kind === "image") {
    return { dataUri: await compressImageToDataUri(file), kind, fileName: file.name };
  }
  if (file.size > MAX_RAW_UPLOAD_BYTES) {
    throw new Error(`"${file.name}" tem ${formatBytes(file.size)} — o limite é de 3 MB por arquivo.`);
  }
  let dataUri = await readAsDataUri(file);
  // Alguns navegadores não informam o MIME de PDFs/MOV — normaliza pro formato que o backend valida.
  if (kind === "document" && !dataUri.startsWith("data:application/pdf")) {
    dataUri = dataUri.replace(/^data:[^;]*;/, "data:application/pdf;");
  }
  if (kind === "file") dataUri = dataUri.replace(/^data:[^;]*;/, `data:${WORK_FILE_TYPES[extOf(file.name)]!.mime};`);
  return { dataUri, kind, fileName: file.name };
}

const dataUriBlob = (dataUri: string) => {
  const [header, b64] = dataUri.split(",");
  const mime = /^data:([^;]+)/.exec(header)?.[1] ?? "application/octet-stream";
  return new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: mime });
};

/** Baixa um data URI com o nome original (CSV, Excel, Markdown e notebooks não abrem bem numa aba). */
export function downloadDataUri(dataUri: string, fileName: string) {
  const url = URL.createObjectURL(dataUriBlob(dataUri));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Texto de um data URI textual (CSV, Markdown, ipynb) para pré-visualização. */
export function textOfDataUri(dataUri: string, maxChars = 6000): string {
  const b64 = dataUri.slice(dataUri.indexOf(",") + 1);
  const bytes = Uint8Array.from(atob(b64.slice(0, Math.ceil((maxChars * 4) / 3 / 4) * 4 + 8)), (c) => c.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes).slice(0, maxChars);
}

/** Abre um data URI (ex.: PDF) numa nova aba via blob — navegadores bloqueiam navegar direto pra data: URLs. */
export function openDataUriInNewTab(dataUri: string) {
  const [header, b64] = dataUri.split(",");
  const mime = /^data:([^;]+)/.exec(header)?.[1] ?? "application/octet-stream";
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  window.open(url, "_blank", "noopener,noreferrer");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
