import { useEffect, useState } from "react";
import { ChevronRight, FileText, RefreshCw } from "lucide-react";
import { api } from "./api.js";
import type { UiArtifactRecord, UiRunDetail } from "../../web-api.js";

interface Preview {
  content: string;
  sizeBytes: number;
  truncated: boolean;
  diskHash: string;
  hashMatchesRegistration: boolean;
}

function ArtifactPreview({ runId, artifactId }: { runId: string; artifactId: string }) {
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    // 每次展开重新读取磁盘。文件可能已被后续执行改写，验证标记只能描述登记时的版本。
    let active = true;
    setError("");
    setPreview(undefined);
    const query = new URLSearchParams({ runId, artifactId });
    void api<Preview>("/api/artifact?" + query).then(
      (value) => { if (active) setPreview(value); },
      (err) => { if (active) setError(err.message); },
    );
    return () => { active = false; };
  }, [runId, artifactId, revision]);

  return <>
    <div className="rv-preview-head">
      {error ? <span className="rv-danger">{error}</span>
        : !preview ? "正在读取文件…"
        : preview.hashMatchesRegistration ? "磁盘文件与登记内容一致"
        : <span className="rv-danger">文件在登记后已更改，原验证结果不适用于当前内容。当前 SHA-256 为 {preview.diskHash}</span>}
      <button className="rv-icon" aria-label="重新读取文件" title="重新读取文件"
        disabled={!error && !preview} onClick={() => setRevision((v) => v + 1)}><RefreshCw size={14} /></button>
    </div>
    {preview && (preview.content.includes("\0")
      ? <p>二进制文件不支持文本预览。</p>
      : <pre>{preview.content || "（空文件）"}</pre>)}
    {preview?.truncated && <p>仅预览部分内容，文件共 {preview.sizeBytes.toLocaleString()} 字节。</p>}
  </>;
}

function Artifact({ file, runId, delivered }: { file: UiArtifactRecord; runId: string; delivered: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const verification = file.verified === undefined ? "未验证" : file.verified ? "验证通过" : "验证未通过";
  return <details className="rv-artifact" onToggle={(e) => setExpanded(e.currentTarget.open)}>
    <summary>
      <FileText size={17} />
      <span className="rv-file-name">{file.path || file.logicalId}</span>
      <span className="rv-file-state">
        <span className={file.drift || file.verified === false ? "rv-danger" : ""}>
          {file.drift === "CHANGED" ? "文件已更改" : file.drift === "UNAVAILABLE" ? "文件暂不可读" : verification}
        </span>
        {delivered && <span className="rv-success">已交付</span>}
      </span>
      <ChevronRight className="rv-caret" size={15} />
    </summary>
    {expanded && <div className="rv-file-detail">
      <p>{file.logicalId} · v{file.version} · {file.role} · {file.kind} · {file.sizeBytes.toLocaleString()} 字节</p>
      <p>登记时{verification} {file.verifyDetail}</p>
      <p>SHA-256 · {file.contentHash}</p>
      {file.sourceResourceRef && <p>来源 · {file.sourceResourceRef}</p>}
      {file.path && <ArtifactPreview runId={runId} artifactId={file.artifactId} />}
    </div>}
  </details>;
}

export function Artifacts({ detail, all = false }: { detail: UiRunDetail; all?: boolean }) {
  const ids = new Set(detail.outcome?.deliveredArtifactIds);
  const files = all ? detail.artifacts : detail.artifacts.filter((file) => ids.has(file.artifactId));
  if (!files.length) return null;
  return <div className="rv-artifacts" aria-label={all ? "所有产物" : "交付物"}>
    {files.map((file) =>
      <Artifact key={detail.runId + file.artifactId} file={file} runId={detail.runId} delivered={ids.has(file.artifactId)} />)}
  </div>;
}
