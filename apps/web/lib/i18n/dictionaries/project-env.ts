export interface ProjectEnvDict {
  title: string;
  subtitle: string;
  showValues: string;
  hideValues: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  removeVarAriaLabel: string;
  addVarButton: string;
  saveError: string;
  applyError: string;
  unknownError: string;
  saved: string;
  applying: string;
  applyPending: string;
  applyPendingAction: string;
  applyRetry: string;
  applyFailed: string;
  pasteEnvButton: string;
  pasteEnvTitle: string;
  pasteEnvDescription: string;
  pasteEnvPlaceholder: string;
  pasteEnvImportButton: string;
  pasteEnvEmptyError: string;
  portVarHint: string;
  ungroupedLabel: string;
}

export const projectEnvEn: ProjectEnvDict = {
  title: "Environment variables",
  subtitle: "Saving automatically redeploys the project so the running container picks up the new values.",
  showValues: "Show values",
  hideValues: "Hide values",
  keyPlaceholder: "VARIABLE_NAME",
  valuePlaceholder: "value",
  removeVarAriaLabel: "Remove variable",
  addVarButton: "Add variable",
  saveError: "Failed to save.",
  applyError: "Failed to apply the environment to the container.",
  unknownError: "Unknown error",
  saved: "Saved and applied to the container.",
  applying: "Applying to the container...",
  applyPending: "Saved. Application pending.",
  applyPendingAction: "Apply pending",
  applyRetry: "Try applying again",
  applyFailed: "Failed to apply the environment.",
  pasteEnvButton: "Paste a whole .env",
  pasteEnvTitle: "Paste a whole .env",
  pasteEnvDescription: "Paste the full contents of a .env file (KEY=value, one per line). Comments and blank lines are ignored; matching keys get updated, new ones are added below. Click Save afterwards for it to take effect.",
  pasteEnvPlaceholder: "DATABASE_URL=...\nAPI_KEY=...",
  pasteEnvImportButton: "Import",
  pasteEnvEmptyError: "No variables recognized. Use the KEY=value format, one per line.",
  portVarHint: "Korrelo already maps the public port automatically - this only affects which port your app listens on inside the container. Usually fine to leave as is.",
  ungroupedLabel: "Other",
};

export const projectEnvPt: ProjectEnvDict = {
  title: "Variáveis de ambiente",
  subtitle: "Salvar já reimplanta o projeto sozinho, pro container rodando pegar os valores novos.",
  showValues: "Mostrar valores",
  hideValues: "Ocultar valores",
  keyPlaceholder: "NOME_DA_VARIAVEL",
  valuePlaceholder: "valor",
  removeVarAriaLabel: "Remover variável",
  addVarButton: "Adicionar variável",
  saveError: "Falha ao salvar.",
  applyError: "Falha ao aplicar o ambiente ao container.",
  unknownError: "Erro desconhecido",
  saved: "Salvo e aplicado ao container.",
  applying: "Aplicando ao container...",
  applyPending: "Salvo. Aplicação pendente.",
  applyPendingAction: "Aplicar pendente",
  applyRetry: "Tentar aplicar de novo",
  applyFailed: "Falha ao aplicar o ambiente.",
  pasteEnvButton: "Colar um .env inteiro",
  pasteEnvTitle: "Colar um .env inteiro",
  pasteEnvDescription: "Cole o conteúdo completo de um arquivo .env (CHAVE=valor, uma por linha). Comentários e linhas em branco são ignorados; chaves que já existem são atualizadas, as novas são adicionadas abaixo. Clica em Salvar depois pra valer.",
  pasteEnvPlaceholder: "DATABASE_URL=...\nAPI_KEY=...",
  pasteEnvImportButton: "Importar",
  pasteEnvEmptyError: "Nenhuma variável reconhecida. Use o formato CHAVE=valor, uma por linha.",
  portVarHint: "O Korrelo já mapeia a porta pública sozinho - isso só afeta em qual porta seu app escuta por dentro do container. Geralmente pode deixar como está.",
  ungroupedLabel: "Outras",
};
