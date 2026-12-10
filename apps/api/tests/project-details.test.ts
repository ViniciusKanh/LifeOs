import { describe, it, expect } from "vitest";
import { createAuthenticatedAgent } from "./helpers.js";

// PNG 1x1 transparente — suficiente para testar o fluxo de anexo.
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PDF = `data:application/pdf;base64,${Buffer.from("%PDF-1.4\n%%EOF").toString("base64")}`;

describe("Projetos — cadastro completo, visão geral e documentos", () => {
  it("salva metadados completos e devolve links/tags como arrays", async () => {
    const { agent } = await createAuthenticatedAgent();
    const res = await agent.post("/api/projects").send({
      name: "Dissertação",
      kind: "academic",
      status: "active",
      priority: "Alta",
      startDate: "2030-01-01",
      dueDate: "2030-06-30",
      objective: "Defender a dissertação",
      client: "UNESP",
      budget: 1500,
      repositoryUrl: "https://github.com/exemplo/repo",
      links: [{ label: "Overleaf", url: "https://overleaf.com/x" }],
      tags: ["mestrado", "ia"],
    });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe("active");
    expect(res.body.tags).toEqual(["mestrado", "ia"]);
    expect(res.body.links[0].label).toBe("Overleaf");
    expect(res.body.due_date).toBe("2030-06-30");

    const done = await agent.patch(`/api/projects/${res.body.id}`).send({ status: "completed" });
    expect(done.body.completed_at).not.toBeNull();
  });

  it("recusa prazo anterior ao início", async () => {
    const { agent } = await createAuthenticatedAgent();
    const res = await agent.post("/api/projects").send({ name: "X", startDate: "2030-02-01", dueDate: "2030-01-01" });
    expect(res.status).toBe(400);
  });

  it("aceita CSV, XLSX, Markdown e Jupyter como documentos do projeto e recusa HTML/SVG", async () => {
    const { agent } = await createAuthenticatedAgent();
    const project = await agent.post("/api/projects").send({ name: "Dados" });
    const task = await agent.post("/api/tasks").send({ title: "Análise", projectId: project.body.id });
    const b64 = (t: string) => Buffer.from(t).toString("base64");
    const files = [
      [`data:text/csv;base64,${b64("a,b\n1,2")}`, "base.csv"],
      [`data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${b64("PK")}`, "planilha.xlsx"],
      [`data:text/markdown;base64,${b64("# Notas")}`, "notas.md"],
      [`data:application/x-ipynb+json;base64,${b64('{"cells":[]}')}`, "modelo.ipynb"],
    ];
    for (const [dataUri, fileName] of files) {
      const r = await agent.post(`/api/tasks/${task.body.id}/attachments`).send({ dataUri, fileName });
      expect(r.status).toBe(201);
      expect(r.body.kind).toBe("document");
    }
    for (const bad of [`data:image/svg+xml;base64,${b64("<svg/>")}`, `data:text/html;base64,${b64("<b>")}`, `data:application/javascript;base64,${b64("x")}`]) {
      expect((await agent.post(`/api/tasks/${task.body.id}/attachments`).send({ dataUri: bad, fileName: "x" })).status).toBe(400);
    }
    const docs = await agent.get(`/api/projects/${project.body.id}/documents`);
    expect(docs.body.map((d: { mimeType: string }) => d.mimeType).sort()).toEqual(["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/x-ipynb+json", "text/csv", "text/markdown"]);
  });

  it("deriva documentos do projeto a partir dos anexos das tarefas e isola por usuário", async () => {
    const { agent } = await createAuthenticatedAgent();
    const other = await createAuthenticatedAgent();

    const project = await agent.post("/api/projects").send({ name: "Site" });
    const task = await agent.post("/api/tasks").send({ title: "Layout", projectId: project.body.id });

    const img = await agent.post(`/api/tasks/${task.body.id}/attachments`).send({ dataUri: TINY_PNG, fileName: "print.png" });
    expect(img.status).toBe(201);
    expect(img.body.kind).toBe("image");
    const pdf = await agent.post(`/api/tasks/${task.body.id}/attachments`).send({ dataUri: TINY_PDF, fileName: "briefing.pdf" });
    expect(pdf.body.kind).toBe("document");

    const invalid = await agent.post(`/api/tasks/${task.body.id}/attachments`).send({ dataUri: "data:text/html;base64,PGI+" });
    expect(invalid.status).toBe(400);

    const docs = await agent.get(`/api/projects/${project.body.id}/documents`);
    expect(docs.body).toHaveLength(2);
    expect(docs.body[0].taskTitle).toBe("Layout");

    const overview = await agent.get(`/api/projects/${project.body.id}/overview`);
    expect(overview.body.totals.tasks).toBe(1);
    expect(overview.body.totals.attachments).toBe(2);

    const tasks = await agent.get(`/api/projects/${project.body.id}/tasks`);
    expect(Number(tasks.body[0].attachment_count)).toBe(2);

    // Outro usuário não enxerga nem anexa em tarefa/projeto alheio.
    expect((await other.agent.get(`/api/projects/${project.body.id}/documents`)).status).toBe(404);
    expect((await other.agent.get(`/api/tasks/${task.body.id}/attachments`)).status).toBe(404);
    expect((await other.agent.post(`/api/tasks/${task.body.id}/attachments`).send({ dataUri: TINY_PNG })).status).toBe(404);
    expect((await other.agent.delete(`/api/tasks/${task.body.id}/attachments/${img.body.id}`)).status).toBe(404);

    const del = await agent.delete(`/api/tasks/${task.body.id}/attachments/${img.body.id}`);
    expect(del.status).toBe(204);
  });
});
