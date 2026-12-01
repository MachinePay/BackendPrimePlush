import crypto from "crypto";

/**
 * Acesso da IA Central (ia-central) por chave de API, sem login e sem token
 * vencendo. A chave fica em IA_CENTRAL_API_KEY (Render) e vem no cabeçalho
 * X-API-Key. Quem entra com ela é tratado como admin: o Maestro faz o que o
 * Gabriel e o Leo pedirem (as escritas só saem depois do "sim" deles, do
 * lado da ia-central). Sem a variável (ou com menos de 32 caracteres), a
 * chave fica desligada.
 */
export const chaveIaConfere = (req) => {
  const esperado = process.env.IA_CENTRAL_API_KEY || "";
  const recebido = String(req.headers["x-api-key"] || "");
  if (esperado.length < 32 || !recebido) return false;
  const a = crypto.createHash("sha256").update(recebido).digest();
  const b = crypto.createHash("sha256").update(esperado).digest();
  return crypto.timingSafeEqual(a, b);
};

export const USUARIO_IA = Object.freeze({ role: "admin", via: "ia-central" });
