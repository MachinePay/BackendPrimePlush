// ...existing code...
// ...existing code...
// ...existing code...
// --- Middlewares de Autenticação e Autorização ---

// Atualizar informações do usuário (incluindo senha)

import { sendOrderPdfEmail } from "./services/orderPdfEmail.js";
import express from "express";
import fs from "fs/promises";
import path from "path";
import cors from "cors";
import OpenAI from "openai";
import knex from "knex";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { createClient } from "redis";
import { MercadoPagoConfig, Payment, Preference } from "mercadopago";
import paymentRoutes from "./routes/payment.js";
import * as paymentService from "./services/paymentService.js";
import PDFDocument from "pdfkit";
import superAdminRoutes from "./routes/superadmin.js";
import { chaveIaConfere, USUARIO_IA } from "./middlewares/chaveIa.js";

// Corrige importação para compatibilidade CommonJS/ESM
// Se der erro, tente:
// import superAdminRoutes = require('./routes/superadmin.js');
// ou
// import * as superAdminRoutes from './routes/superadmin.js';

const app = express();
const PORT = process.env.PORT || 3001;

// Configuração CORS para permitir frontend local e produção
app.use(
  cors({
    origin: [
      "http://localhost:3000",
      "https://primeplush.vercel.app",
      "https://primeplush.com.br",
      "https://prime.primeplush.com.br",
    ],
    credentials: true,
  }),
);

// Centraliza as rotas de Super Admin
app.use("/api", superAdminRoutes);

// Endpoint: contagem de pedidos dos últimos 30 dias
app.get("/api/orders/last30days-count", async (req, res) => {
  try {
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const count = await db("orders")
      .where("timestamp", ">=", thirtyDaysAgo.toISOString())
      .count({ total: "id" })
      .first();
    res.json({ count: Number(count.total) || 0 });
  } catch (err) {
    console.error("Erro ao buscar contagem dos últimos 30 dias:", err);
    res
      .status(500)
      .json({ error: "Erro ao buscar contagem dos últimos 30 dias" });
  }
});
// --- Configurações ---
const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;
const MP_DEVICE_ID = process.env.MP_DEVICE_ID;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const KITCHEN_PASSWORD = process.env.KITCHEN_PASSWORD;
const SUPER_ADMIN_PASSWORD = process.env.SUPER_ADMIN_PASSWORD;
const JWT_SECRET = process.env.JWT_SECRET;
const REDIS_URL = process.env.REDIS_URL;

// Permite pedir um produto mesmo sem estoque (uso interno/balcão). A senha
// de admin nunca é validada no frontend: aqui o backend confere a senha e emite um
// token JWT de curta duração que autoriza aquele pedido a deixar o estoque
// negativo. Sem token válido, a checagem normal de estoque continua valendo.
function signStockOverrideToken() {
  return jwt.sign({ type: "stock_override" }, JWT_SECRET, {
    expiresIn: "30m",
  });
}

function isValidStockOverrideToken(token) {
  if (!token || !JWT_SECRET) return false;
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    return decoded && decoded.type === "stock_override";
  } catch {
    return false;
  }
}

// Inicializa SDK do Mercado Pago
let mercadopago = null;
let paymentClient = null;
let preferenceClient = null;

if (MP_ACCESS_TOKEN) {
  const client = new MercadoPagoConfig({
    accessToken: MP_ACCESS_TOKEN,
    options: { timeout: 5000 },
  });
  mercadopago = client;
  paymentClient = new Payment(client);
  preferenceClient = new Preference(client);
  console.log("✅ SDK MercadoPago inicializado com sucesso!");
} else {
  console.warn("⚠️ MP_ACCESS_TOKEN não configurado - SDK desabilitado");
}

// --- Banco de Dados ---
const dbConfig = process.env.DATABASE_URL
  ? {
      client: "pg",
      connection: {
        connectionString: process.env.DATABASE_URL,
        ssl: { rejectUnauthorized: false },
      },
    }
  : {
      client: "sqlite3",
      connection: {
        filename: path.join(process.cwd(), "data", "kiosk.sqlite"),
      },
      useNullAsDefault: true,
    };

const db = knex(dbConfig);

const parseJSON = (data) => {
  if (typeof data === "string") {
    try {
      return JSON.parse(data);
    } catch (e) {
      return [];
    }
  }
  return data || [];
};

// Links de vídeo do produto: lista limpa, sem vazios
const normalizeVideoList = (videos) =>
  Array.isArray(videos)
    ? videos
        .map((url) => (typeof url === "string" ? url.trim() : ""))
        .filter((url) => !!url)
    : [];

// Vídeos salvos no produto (coluna videos) ou o videoUrl antigo
const getProductVideos = (product) => {
  const parsed = normalizeVideoList(parseJSON(product.videos));
  if (parsed.length > 0) return parsed;
  return product.videoUrl ? [product.videoUrl] : [];
};

// Ordem do carrossel do produto: [{ type: "image" | "video", url }]
const normalizeMediaList = (media) =>
  Array.isArray(media)
    ? media
        .map((item) => ({
          type: item?.type === "video" ? "video" : "image",
          url: typeof item?.url === "string" ? item.url.trim() : "",
        }))
        .filter((item) => !!item.url)
    : [];

// Mídias na ordem salva; produtos antigos: fotos primeiro, depois vídeos
const getProductMedia = (product, images) => {
  const parsed = normalizeMediaList(parseJSON(product.media));
  if (parsed.length > 0) return parsed;
  return [
    ...images.map((url) => ({ type: "image", url })),
    ...getProductVideos(product).map((url) => ({ type: "video", url })),
  ];
};

// Quando o admin manda a lista ordenada (media), as listas de imagens e de
// vídeos saem dela, na mesma ordem.
const applyMediaToProductBody = (body) => {
  if (!Array.isArray(body?.media)) return;
  const media = normalizeMediaList(body.media);
  body.media = media;
  body.images = media.filter((m) => m.type === "image").map((m) => m.url);
  body.videos = media.filter((m) => m.type === "video").map((m) => m.url);
};

// Helper para registrar movimentações de estoque no banco
async function logStockMovement({
  productId,
  productName,
  quantity,
  type,
  orderId = null,
  stockBefore = null,
  stockAfter = null,
  conn = db,
}) {
  try {
    await conn("stock_movements").insert({
      productId,
      productName,
      quantity, // negativo = saída, positivo = entrada
      type,
      orderId,
      stock_before: stockBefore,
      stock_after: stockAfter,
      created_at: new Date(),
    });
  } catch (e) {
    console.warn("⚠️ Erro ao registrar movimentação de estoque:", e.message);
  }
}

// Quanto do item já saiu do estoque real. Pedidos antigos não guardam
// `stockDeducted`: nesses, pago ou entregue significa tudo descontado.
// Pedido com deductOnDelivery nunca desconta no pagamento: sem
// `stockDeducted`, nada saiu (antes caía no legado e a entrega não baixava).
const getItemStockDeducted = (order, item) => {
  if (item.stockDeducted !== undefined && item.stockDeducted !== null) {
    return Number(item.stockDeducted) || 0;
  }
  if (order.deductOnDelivery) return 0;
  const legacyDeducted =
    order.entregueCliente == 1 ||
    order.paymentStatus === "paid" ||
    order.paymentStatus === "authorized";
  return legacyDeducted ? Number(item.quantity) || 0 : 0;
};

// Pedido feito pelo admin não reserva estoque; liberar reserva dele tiraria
// a reserva de outros pedidos.
const isItemReserved = (item) => item?.reserved !== false;

// Desconta do estoque a diferença entre `targetFor(item)` e o que o item já
// teve descontado, liberando a mesma quantidade da reserva. Idempotente.
// Retorna os itens com `stockDeducted` atualizado (o chamador salva no pedido).
async function deductOrderStock(order, items, targetFor, conn = db) {
  const updatedItems = [];
  for (const item of items) {
    const quantity = Number(item.quantity) || 0;
    const already = getItemStockDeducted(order, item);
    const target = Math.min(quantity, Math.max(0, Number(targetFor(item)) || 0));
    const delta = target - already;

    if (delta > 0) {
      const product = await conn("products").where({ id: item.id }).first();
      if (product && product.stock !== null) {
        // Sem floor em 0: pedido liberado via PIN de balcão pode ficar
        // negativo de propósito. Decremento atômico: duas vendas ao mesmo
        // tempo não podem sobrescrever uma à outra.
        await conn("products").where({ id: item.id }).decrement("stock", delta);
        const newReserved = isItemReserved(item)
          ? Math.max(0, (product.stock_reserved || 0) - delta)
          : product.stock_reserved || 0;
        if (newReserved !== (product.stock_reserved || 0)) {
          await conn("products")
            .where({ id: item.id })
            .update({ stock_reserved: newReserved });
        }
        const after = await conn("products").where({ id: item.id }).first();
        const newStock = Number(after?.stock) || 0;
        await logStockMovement({
          productId: item.id,
          productName: item.name,
          quantity: -delta,
          type: "sale",
          orderId: order.id,
          stockBefore: newStock + delta,
          stockAfter: newStock,
          conn,
        });
        console.log(
          `  ✅ ${item.name}: ${newStock + delta} → ${newStock} (-${delta}), reserva: ${product.stock_reserved} → ${newReserved}`,
        );
      }
    }

    updatedItems.push({ ...item, stockDeducted: Math.max(already, target) });
  }
  return updatedItems;
}

// Payload do token se for de admin válido; null caso contrário.
const getAdminTokenPayload = (req) => {
  if (req.headers["x-api-key"]) return chaveIaConfere(req) ? { ...USUARIO_IA } : null;
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];
  if (!token) return null;
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    return payload?.role === "admin" ? payload : null;
  } catch {
    return null;
  }
};

const dbType = process.env.DATABASE_URL
  ? "PostgreSQL (Render)"
  : "SQLite (Local)";
console.log(`🗄️ Usando banco: ${dbType}`);

// --- Configuração Redis para Cache ---
let redisClient = null;
let useRedis = false;

// Cache de pagamentos confirmados - Fallback Map para quando Redis não disponível
const confirmedPayments = new Map();

// Função para inicializar Redis (chamada junto com initDatabase)
async function initRedis() {
  if (REDIS_URL) {
    try {
      console.log("⏳ Conectando ao Redis...");
      redisClient = createClient({ url: REDIS_URL });

      redisClient.on("error", (err) => {
        console.error("❌ Erro Redis:", err.message);
        useRedis = false;
        console.log("⚠️ Usando Map em memória como fallback");
      });

      redisClient.on("connect", () => {
        console.log("✅ Redis conectado com sucesso!");
        useRedis = true;
      });

      // Conecta ao Redis
      await redisClient.connect();
    } catch (error) {
      console.error("❌ Falha ao conectar Redis:", error.message);
      console.log("⚠️ Usando Map em memória como fallback");
      redisClient = null;
      useRedis = false;
    }
  } else {
    console.log("ℹ️ REDIS_URL não configurado - usando Map em memória");
  }
}

// Funções auxiliares para cache unificado (Redis ou Map)
const cachePayment = async (key, value) => {
  if (useRedis && redisClient) {
    try {
      await redisClient.setEx(key, 3600, JSON.stringify(value)); // Expira em 1 hora
      return true;
    } catch (error) {
      console.error("❌ Erro ao salvar no Redis, usando Map:", error.message);
      confirmedPayments.set(key, value);
      return true;
    }
  } else {
    confirmedPayments.set(key, value);
    return true;
  }
};

const getCachedPayment = async (key) => {
  if (useRedis && redisClient) {
    try {
      const data = await redisClient.get(key);
      return data ? JSON.parse(data) : null;
    } catch (error) {
      console.error("❌ Erro ao ler do Redis, usando Map:", error.message);
      return confirmedPayments.get(key) || null;
    }
  } else {
    return confirmedPayments.get(key) || null;
  }
};

const deleteCachedPayment = async (key) => {
  if (useRedis && redisClient) {
    try {
      await redisClient.del(key);
    } catch (error) {
      console.error("❌ Erro ao deletar do Redis:", error.message);
    }
  }
  confirmedPayments.delete(key);
};

// ⚠️ CRON JOBS MOVIDOS PARA WORKER SEPARADO
// Ver: workers/cronJobs.js (node-cron) ou workers/bullQueue.js (Bull + Redis)
//
// Benefícios:
// - ✅ Não bloqueia o servidor HTTP
// - ✅ Pode ser escalado independentemente
// - ✅ Reinicia automaticamente em caso de erro
// - ✅ Logs isolados e estruturados
//
// Para iniciar o worker:
// - Desenvolvimento: npm run worker
// - Produção: pm2 start workers/cronJobs.js --name worker-cron

// Função para limpar cache antigo (a cada 1 hora) - apenas para Map (Redis tem TTL automático)
// Este permanece no servidor principal pois precisa acessar o Map em memória
setInterval(() => {
  if (!useRedis) {
    const oneHourAgo = Date.now() - 3600000;
    for (const [key, value] of confirmedPayments.entries()) {
      if (value.timestamp < oneHourAgo) {
        confirmedPayments.delete(key);
      }
    }
  }
}, 3600000);

// --- Inicialização do Banco (SEED) ---
async function initDatabase() {
  // Adiciona colunas extras para pagamento se não existirem
  const paymentCols = [
    { name: "paymentType", type: "string" },
    { name: "paymentMethod", type: "string" },
    { name: "installments", type: "integer" },
    { name: "fee", type: "decimal" },
    // Pagamento em dinheiro na loja: valor entregue pelo cliente e troco
    { name: "cashReceived", type: "decimal" },
    { name: "cashChange", type: "decimal" },
    // Entrega ao cliente (total ou parcial)
    { name: "entregueCliente", type: "boolean" },
    // Venda feita pelo admin: o estoque só é descontado conforme a entrega
    { name: "deductOnDelivery", type: "boolean" },
    // Pagamento mesclado: JSON [{ method, amount, installments?, cashReceived?, cashChange? }]
    { name: "paymentSplits", type: "text" },
  ];
  for (const col of paymentCols) {
    const hasCol = await db.schema.hasColumn("orders", col.name);
    if (!hasCol) {
      await db.schema.table("orders", (table) => {
        if (col.type === "string") table.string(col.name);
        if (col.type === "integer") table.integer(col.name);
        if (col.type === "decimal") table.decimal(col.name, 8, 2);
        if (col.type === "boolean") table.boolean(col.name).defaultTo(false);
        if (col.type === "text") table.text(col.name);
      });
      console.log(`✅ Coluna '${col.name}' adicionada à tabela orders`);
    }
  }
  console.log("⏳ Verificando tabelas...");

  // ========== TABELA DE RECEBIMENTOS DO SUPER ADMIN ==========
  const hasReceivables = await db.schema.hasTable("super_admin_receivables");
  if (!hasReceivables) {
    await db.schema.createTable("super_admin_receivables", (table) => {
      table.increments("id").primary();
      table.decimal("amount", 10, 2).notNullable();
      table.text("order_ids");
      table.timestamp("received_at").defaultTo(db.fn.now());
    });
    console.log("✅ Tabela 'super_admin_receivables' criada com sucesso");
  } else {
    // Adiciona a coluna order_ids se não existir
    const hasOrderIds = await db.schema.hasColumn(
      "super_admin_receivables",
      "order_ids",
    );
    if (!hasOrderIds) {
      await db.schema.alterTable("super_admin_receivables", (table) => {
        table.text("order_ids");
      });
      console.log(
        "✅ Coluna 'order_ids' adicionada à tabela 'super_admin_receivables'",
      );
    }
  }

  const hasProducts = await db.schema.hasTable("products");
  if (!hasProducts) {
    await db.schema.createTable("products", (table) => {
      table.string("id").primary();
      table.string("name").notNullable();
      table.decimal("price", 8, 2).notNullable();
      table.decimal("priceRaw", 8, 2).notNullable().defaultTo(0); // Preço bruto
      table.string("category").notNullable();
      table.string("videoUrl");
      table.string("imageUrl"); // URL da imagem do produto
      table.text("images"); // Lista de URLs das imagens (JSON)
      table.text("videos"); // Lista de links de vídeos do YouTube (JSON)
      table.text("media"); // Ordem do carrossel: fotos e vídeos (JSON)
      table.boolean("popular").defaultTo(false);
      table.integer("stock"); // NULL = estoque ilimitado, 0 = esgotado
      table.integer("stock_reserved").defaultTo(0); // Estoque reservado temporariamente
      table.integer("minStock").defaultTo(0); // Estoque mínimo
    });
    // Adiciona coluna imageUrl se não existir
    const hasImageUrl = await db.schema.hasColumn("products", "imageUrl");
    if (!hasImageUrl) {
      await db.schema.table("products", (table) => {
        table.string("imageUrl");
      });
      console.log("✅ Coluna imageUrl adicionada");
    }
  } else {
    // Remover coluna description se existir
    const hasDescription = await db.schema.hasColumn("products", "description");
    if (hasDescription) {
      try {
        await db.schema.table("products", (table) => {
          table.dropColumn("description");
        });
        console.log("✅ Coluna description removida");
      } catch (e) {
        console.warn(
          "⚠️ Não foi possível remover coluna description (pode ser limitação do SQLite)",
        );
      }
    }
    // Adiciona coluna priceRaw se não existir
    const hasPriceRaw = await db.schema.hasColumn("products", "priceRaw");
    if (!hasPriceRaw) {
      await db.schema.table("products", (table) => {
        table.decimal("priceRaw", 8, 2).notNullable().defaultTo(0);
      });
      console.log("✅ Coluna priceRaw adicionada");
    }
    // Adiciona coluna minStock se não existir
    const hasMinStock = await db.schema.hasColumn("products", "minStock");
    if (!hasMinStock) {
      await db.schema.table("products", (table) => {
        table.integer("minStock").defaultTo(0);
      });
      console.log("✅ Coluna minStock adicionada");
    }
    // ...existing code para stock_reserved e stock...
    const hasReservedColumn = await db.schema.hasColumn(
      "products",
      "stock_reserved",
    );
    if (!hasReservedColumn) {
      await db.schema.table("products", (table) => {
        table.integer("stock_reserved").defaultTo(0);
      });
      console.log("✅ Coluna stock_reserved adicionada");
    }
    const hasStock = await db.schema.hasColumn("products", "stock");
    if (!hasStock) {
      await db.schema.table("products", (table) => {
        table.integer("stock");
      });
      console.log("✅ Coluna stock adicionada à tabela products");
    }
    const hasImages = await db.schema.hasColumn("products", "images");
    if (!hasImages) {
      await db.schema.table("products", (table) => {
        table.text("images");
      });
      console.log("✅ Coluna images adicionada à tabela products");
    }
    const hasVideos = await db.schema.hasColumn("products", "videos");
    if (!hasVideos) {
      await db.schema.table("products", (table) => {
        table.text("videos");
      });
      console.log("✅ Coluna videos adicionada à tabela products");
    }
    const hasMedia = await db.schema.hasColumn("products", "media");
    if (!hasMedia) {
      await db.schema.table("products", (table) => {
        table.text("media");
      });
      console.log("✅ Coluna media adicionada à tabela products");
    }
  }

  const hasUsers = await db.schema.hasTable("users");
  if (!hasUsers) {
    await db.schema.createTable("users", (table) => {
      table.string("id").primary();
      table.string("name").notNullable();
      table.string("email").unique();
      table.string("cpf").unique();
      table.json("historico").defaultTo("[]");
      table.integer("pontos").defaultTo(0);
    });
  }

  // Funcionários com login próprio no painel admin e abas liberadas pelo
  // admin master (quem entra com ADMIN_PASSWORD).
  const hasStaffUsers = await db.schema.hasTable("staff_users");
  if (!hasStaffUsers) {
    await db.schema.createTable("staff_users", (table) => {
      table.string("id").primary();
      table.string("name").notNullable();
      table.string("username").notNullable().unique();
      table.string("passwordHash").notNullable();
      table.string("passwordSalt").notNullable();
      table.text("permissions").defaultTo("[]");
      table.boolean("active").defaultTo(true);
      table.string("createdAt");
      table.string("updatedAt");
      table.string("lastLoginAt");
    });
    console.log("✅ Tabela staff_users criada");
  }
  if (!(await db.schema.hasColumn("staff_users", "email"))) {
    await db.schema.table("staff_users", (table) => {
      table.string("email");
    });
    console.log("✅ Coluna email adicionada à tabela staff_users");
  }

  const hasOrders = await db.schema.hasTable("orders");
  if (!hasOrders) {
    await db.schema.createTable("orders", (table) => {
      table.string("id").primary();
      table
        .string("userId")
        .references("id")
        .inTable("users")
        .onDelete("SET NULL");
      table.string("userName");
      table.decimal("total", 8, 2).notNullable();
      table.string("timestamp").notNullable();
      table.string("status").defaultTo("active");
      table.string("paymentStatus").defaultTo("pending");
      table.string("paymentId");
      table.json("items").notNullable();
      table.timestamp("completedAt");
      table.boolean("hiddenFromHistory").defaultTo(false);
      table.timestamp("hiddenAt");
      table.string("hiddenBy");
    });
  }

  // Adiciona a coluna 'observation' se ela não existir
  const hasObservationColumn = await db.schema.hasColumn(
    "orders",
    "observation",
  );
  if (!hasObservationColumn) {
    await db.schema.table("orders", (table) => {
      table.text("observation"); // Usando text para permitir observações mais longas
    });
    console.log("✅ Coluna 'observation' adicionada à tabela orders");
  }

  const hasHiddenFromHistoryColumn = await db.schema.hasColumn(
    "orders",
    "hiddenFromHistory",
  );
  if (!hasHiddenFromHistoryColumn) {
    await db.schema.table("orders", (table) => {
      table.boolean("hiddenFromHistory").defaultTo(false);
    });
    console.log("✅ Coluna 'hiddenFromHistory' adicionada à tabela orders");
  }

  const hasHiddenAtColumn = await db.schema.hasColumn("orders", "hiddenAt");
  if (!hasHiddenAtColumn) {
    await db.schema.table("orders", (table) => {
      table.timestamp("hiddenAt");
    });
    console.log("✅ Coluna 'hiddenAt' adicionada à tabela orders");
  }

  const hasHiddenByColumn = await db.schema.hasColumn("orders", "hiddenBy");
  if (!hasHiddenByColumn) {
    await db.schema.table("orders", (table) => {
      table.string("hiddenBy");
    });
    console.log("✅ Coluna 'hiddenBy' adicionada à tabela orders");
  }

  // ========== TABELA DE CATEGORIAS (Multi-tenancy) ==========
  if (!(await db.schema.hasTable("categories"))) {
    await db.schema.createTable("categories", (table) => {
      table.string("id").primary();
      table.string("name").notNullable();
      table.string("icon").defaultTo("📦"); // Emoji da categoria
      table.integer("order").defaultTo(0); // Ordem de exibição
      table.timestamp("created_at").defaultTo(db.fn.now());
    });
    console.log("✅ Tabela 'categories' criada com sucesso");
  }

  // ========== TABELA DE BANNERS DA HOME ==========
  // Guarda os banners promocionais exibidos no topo do catálogo. A imagem é
  // uma URL (mesmo modelo usado pelos produtos), então o admin pode apontar
  // para um arquivo do /public do site ou para uma imagem hospedada fora.
  if (!(await db.schema.hasTable("banners"))) {
    await db.schema.createTable("banners", (table) => {
      table.string("id").primary();
      table.text("image").notNullable(); // URL da arte do banner
      table.string("alt").defaultTo(""); // Texto alternativo (acessibilidade)
      table.string("buttonLabel").defaultTo("Ver coleção"); // Rótulo do botão
      table.string("category"); // Categoria cadastrada para onde o botão leva
      table.string("query"); // Fallback: busca por texto
      table.integer("order").defaultTo(0); // Ordem no carrossel
      table.boolean("active").defaultTo(true);
      table.timestamp("created_at").defaultTo(db.fn.now());
    });
    console.log("✅ Tabela 'banners' criada com sucesso");

    // Semeia os banners que antes eram fixos no frontend, para que a home
    // continue igual até o admin editar/trocar as artes. Só roda na criação
    // da tabela — apagar todos os banners não os faz voltar no restart.
    const defaultBanners = [
      { image: "/1.jpg", alt: "Fofo, macio e feito para encantar", buttonLabel: "Ver catálogo" },
      { image: "/2.jpg", alt: "Coleção Pokémon GG", buttonLabel: "Ver coleção", category: "Pokémon" },
      { image: "/3.jpg", alt: "Coleção Stitch GG", buttonLabel: "Ver coleção", category: "Stich" },
      { image: "/4.jpg", alt: "Coleção Capitão América", buttonLabel: "Ver coleção", query: "Capitão América" },
      { image: "/5.jpg", alt: "Pelúcias Premium", buttonLabel: "Ver coleção", category: "Pelúcias Prime" },
      { image: "/6.jpg", alt: "Coleção Charming", buttonLabel: "Ver coleção", query: "Charming" },
    ];
    await db("banners").insert(
      defaultBanners.map((banner, index) => ({
        id: `banner_seed_${index + 1}`,
        image: banner.image,
        alt: banner.alt,
        buttonLabel: banner.buttonLabel,
        category: banner.category || null,
        query: banner.query || null,
        order: index,
        active: true,
      })),
    );
    console.log("✅ Banners padrão inseridos na tabela 'banners'");
  }

  // ========== TABELA DE MOVIMENTAÇÕES DE ESTOQUE ==========
  if (!(await db.schema.hasTable("stock_movements"))) {
    await db.schema.createTable("stock_movements", (table) => {
      table.increments("id").primary();
      table.string("productId").notNullable();
      table.string("productName").notNullable();
      table.integer("quantity").notNullable(); // negativo = saída, positivo = entrada
      table.string("type").notNullable(); // 'sale', 'manual', 'cancel', 'return'
      table.string("orderId"); // nullable — só para movimentações de venda
      table.integer("stock_before");
      table.integer("stock_after");
      table.timestamp("created_at").defaultTo(db.fn.now());
    });
    console.log("✅ Tabela 'stock_movements' criada com sucesso");
  }

  if (!(await db.schema.hasColumn("stock_movements", "stock_before"))) {
    await db.schema.table("stock_movements", (table) => {
      table.integer("stock_before");
    });
    console.log("Coluna stock_before adicionada em stock_movements");
  }

  if (!(await db.schema.hasColumn("stock_movements", "stock_after"))) {
    await db.schema.table("stock_movements", (table) => {
      table.integer("stock_after");
    });
    console.log("Coluna stock_after adicionada em stock_movements");
  }

  // Modo single-tenant: não cria tabela de lojas
  // Configure as credenciais Mercado Pago no .env
  // ...existing code...

  // Endpoint para gerar e baixar o PDF do pedido
  app.get("/api/orders/:id/receipt-pdf", async (req, res) => {
    try {
      const orderId = req.params.id;
      // Buscar o pedido no banco de dados
      const order = await db("orders").where({ id: orderId }).first();
      if (!order) {
        return res.status(404).json({ error: "Pedido não encontrado" });
      }
      // Buscar itens do pedido a partir da tabela order_products
      const orderProducts = await db("order_products").where({
        order_id: order.id,
      });
      // Buscar dados dos produtos para cada item
      const items = [];
      for (const op of orderProducts) {
        const product = await db("products")
          .where({ id: op.product_id })
          .first();
        items.push({
          id: op.product_id,
          name: product ? product.name : "-",
          price: op.price,
          quantity: op.quantity,
        });
      }
      order.items = items;

      // Buscar dados do usuário
      let user = null;
      if (order.userId) {
        user = await db("users").where({ id: order.userId }).first();
      }
      if (user) {
        order.userName = user.name || order.userName;
        order.email = user.email || order.email;
        order.cpf = user.cpf || order.cpf;
        // Adicione outros campos conforme necessário (telefone, endereço, etc.)
        // Exemplo:
        order.phone = user.phone || order.phone;
        order.address = user.address || order.address;
        order.cep = user.cep || order.cep;
      }

      // PDF estilizado
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `inline; filename=pedido-${order.id}.pdf`,
      );
      const { generateStyledOrderPdf } =
        await import("./services/styledOrderPdf.js");
      generateStyledOrderPdf(order, res);
    } catch (error) {
      console.error("Erro ao gerar PDF do pedido:", error);
      res.status(500).json({ error: "Erro ao gerar PDF do pedido" });
    }
  });
  // ...existing code...
  // ========== LOGIN POR CPF E SENHA ===========
  app.post("/api/users/login", async (req, res) => {
    const { cpf, email, password } = req.body; // Mantemos 'cpf' no destructuring para não quebrar o contrato

    if ((!cpf && !email) || !password) {
      return res.status(400).json({ error: "Documento e senha obrigatórios" });
    }

    const docClean = String(cpf || "").replace(/\D/g, "");
    const emailClean = normalizeEmail(email);

    // Validação de tamanho para evitar consultas desnecessárias
    if (!emailClean && docClean.length !== 11 && docClean.length !== 14) {
      return res
        .status(400)
        .json({ error: "Documento inválido. Deve ser CPF ou CNPJ." });
    }

    try {
      // Login pelo e-mail do cadastro ou pelo CPF/CNPJ
      const user = emailClean
        ? await db("users").whereRaw("lower(email) = ?", [emailClean]).first()
        : await db("users").where({ cpf: docClean }).first();

      if (!user) {
        return res.status(404).json({ error: "Usuário não encontrado" });
      }

      if (!verifyCustomerPassword(password, user.password)) {
        return res.status(401).json({ error: "Senha incorreta" });
      }

      // Senha antiga em texto puro: troca por hash agora
      if (!isHashedCustomerPassword(user.password)) {
        await db("users")
          .where({ id: user.id })
          .update({ password: hashCustomerPassword(password) });
      }

      res.json({
        success: true,
        user: sanitizeUser(user),
      });
    } catch (e) {
      console.error("❌ Erro ao autenticar usuário:", e);
      res.status(500).json({ error: "Erro ao autenticar usuário" });
    }
  });

  const result = await db("products").count("id as count").first();
  if (Number(result.count) === 0) {
    try {
      const menuDataPath = path.join(process.cwd(), "data", "menu.json");
      const rawData = await fs.readFile(menuDataPath, "utf-8");
      await db("products").insert(JSON.parse(rawData));
      console.log("✅ Menu carregado com sucesso!");
    } catch (e) {
      console.error("⚠️ Erro ao carregar menu.json:", e.message);
    }
  } else {
    console.log(`✅ O banco já contém ${result.count} produtos.`);
  }

  // Verifica OpenAI
  if (openai) {
    console.log("🤖 OpenAI configurada - IA disponível");
  } else {
    console.log("⚠️ OpenAI NÃO configurada - OPENAI_API_KEY não encontrada");
  }
}

// ...a definição da rota PUT /api/users/:id deve ser movida para depois dos middlewares, logo após app.use(express.json()) e app.use(cors(...))

// --- Middlewares ---

// Permissões CORS para web e apps móveis (Capacitor)

const allowedOrigins = [
  "http://localhost:3000",
  "https://primeplush.com.br",
  "https://prime.primeplush.com.br",
  process.env.FRONTEND_URL,
].filter(Boolean);

app.use(
  cors({
    origin: function (origin, callback) {
      // Permite requisições sem origin (apps móveis nativos)
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      } else {
        console.warn(`CORS bloqueado para origem: ${origin}`);
        return callback(new Error("Not allowed by CORS"));
      }
    },
    methods: ["GET", "POST", "DELETE", "PUT", "OPTIONS"],
    credentials: true,
  }),
);
app.use(express.json());

// Endpoint para listar todos os produtos (admin)

// --- Rotas de Pagamento Multi-tenant ---
// TEMPORARIAMENTE DESABILITADO - Usando rotas antigas funcionais (linhas 1807+)
// app.use("/api/payment", paymentRoutes);

// --- Rotas Básicas ---
app.get("/", (req, res) => {
  res.send(`
    <div style="font-family: sans-serif; text-align: center; padding: 20px;">
      <h1>Pastelaria Backend Online 🚀</h1>
      <p>Banco: <strong>${dbType}</strong></p>
      <p>Status: <strong>OPERACIONAL (Modo Busca por Valor)</strong></p>
    </div>
  `);
});

app.get("/health", (req, res) =>
  res.status(200).json({ status: "ok", db: dbType }),
);

// Endpoint de debug removido: store_id não é mais utilizado

// Rota de teste do webhook (para verificar se está acessível)
app.get("/api/webhooks/mercadopago", (req, res) => {
  console.log("📋 GET recebido no webhook - Teste manual ou verificação do MP");
  res.status(200).json({
    message: "Webhook endpoint ativo! Use POST para enviar notificações.",
    ready: true,
    method: "GET - Para receber notificações reais, o MP deve usar POST",
  });
});

// --- Rota de Autenticação Segura ---
app.post("/api/auth/login", (req, res) => {
  const { role, password } = req.body;

  if (!role || !password) {
    return res
      .status(400)
      .json({ success: false, message: "Role e senha são obrigatórios" });
  }

  let correctPassword;
  if (role === "admin") {
    correctPassword = ADMIN_PASSWORD;
  } else if (role === "kitchen") {
    correctPassword = KITCHEN_PASSWORD;
  } else if (role === "superadmin") {
    correctPassword = SUPER_ADMIN_PASSWORD;
  } else {
    return res.status(400).json({ success: false, message: "Role inválido" });
  }

  if (!correctPassword) {
    console.error(
      `⚠️ A senha para a role '${role}' não está configurada nas variáveis de ambiente.`,
    );
    return res
      .status(500)
      .json({ success: false, message: "Erro de configuração no servidor." });
  }

  if (password === correctPassword) {
    if (!JWT_SECRET) {
      console.error(
        "🚨 JWT_SECRET não está configurado! Não é possível gerar token.",
      );
      return res
        .status(500)
        .json({ success: false, message: "Erro de configuração no servidor." });
    }
    // Gera o token JWT com a role do usuário, válido por 8 horas
    const token = jwt.sign({ role }, JWT_SECRET, { expiresIn: "8h" });
    console.log(`✅ Login bem-sucedido para a role: ${role}`);
    res.json({ success: true, token });
  } else {
    console.log(`❌ Tentativa de login falhou para a role: ${role}`);
    res.status(401).json({ success: false, message: "Senha inválida" });
  }
});

// Verifica a senha de admin para liberar pedido sem estoque (uso
// interno/balcão). Retorna um token curto que autoriza APENAS o item enviado
// no pedido a deixar o estoque negativo; a senha nunca sai do backend.
app.post("/api/stock-override/verify", (req, res) => {
  const { pin } = req.body;

  if (!JWT_SECRET) {
    console.error("🚨 JWT_SECRET não está configurado!");
    return res
      .status(500)
      .json({ success: false, message: "Erro de configuração no servidor." });
  }

  if (!ADMIN_PASSWORD) {
    console.error("🚨 ADMIN_PASSWORD não está configurado!");
    return res
      .status(500)
      .json({ success: false, message: "Erro de configuração no servidor." });
  }

  if (!pin || String(pin) !== ADMIN_PASSWORD) {
    return res
      .status(401)
      .json({ success: false, message: "Senha de admin inválida" });
  }

  const token = signStockOverrideToken();
  res.json({ success: true, token });
});

// MODO SINGLE-TENANT

// --- Rotas da API (Menu, Usuários, Pedidos) ---

app.get("/api/menu", async (req, res) => {
  try {
    // SINGLE-TENANT: Retorna todos os produtos
    const products = await db("products")
      .select("*")
      .where({ active: true })
      .orderBy("id");
    console.log(
      `✅ [GET /api/menu] Retornando ${products.length} produtos (single-tenant)`,
    );

    res.json(
      products.map((p) => {
        const parsedImages = parseJSON(p.images);
        const normalizedImages =
          Array.isArray(parsedImages) && parsedImages.length > 0
            ? parsedImages
            : p.imageUrl
              ? [p.imageUrl]
              : [];

        const stockAvailable =
          p.stock === null
            ? null // ilimitado
            : Math.max(0, p.stock); // reserva não bloqueia: cliente pode pedir item reservado

        return {
          ...p,
          price: parseFloat(p.price),
          priceRaw: p.priceRaw !== undefined ? parseFloat(p.priceRaw) : 0,
          imageUrl: normalizedImages[0] || p.imageUrl || null,
          images: normalizedImages,
          videos: getProductVideos(p),
          media: getProductMedia(p, normalizedImages),
          stock: p.stock,
          stock_reserved: p.stock_reserved || 0,
          stock_available: stockAvailable,
          isAvailable: stockAvailable === null || stockAvailable > 0,
        };
      }),
    );
  } catch (e) {
    console.error(`❌ [GET /api/menu] ERRO ao buscar menu:`, e.message);
    console.error(`❌ [GET /api/menu] Stack:`, e.stack);
    res.status(500).json({
      error: "Erro ao buscar menu",
      details: e.message,
    });
  }
});

// --- Middlewares de Autenticação e Autorização ---

const authenticateToken = (req, res, next) => {
  // Chave da IA Central (X-API-Key): entra como admin, sem login
  if (req.headers["x-api-key"]) {
    if (!chaveIaConfere(req)) {
      return res.status(401).json({ error: "Chave inválida." });
    }
    req.user = { ...USUARIO_IA };
    return next();
  }
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1]; // Formato: "Bearer TOKEN"

  if (token == null) {
    return res
      .status(401)
      .json({ error: "Acesso negado. Token não fornecido." });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      console.log(`❌ Token inválido: ${err.message}`);
      return res.status(403).json({ error: "Token inválido ou expirado." });
    }
    req.user = user; // Adiciona o payload do token (ex: { role: 'admin' }) à requisição
    next();
  });
};

// --- Funcionários (logins individuais do painel admin) ---

// Abas que o admin master pode liberar para cada funcionário.
const STAFF_PERMISSIONS = [
  "dashboard",
  "pedidos",
  "clientes",
  "produtos",
  "categorias",
  "banners",
  "gestao",
  "relatorios",
  "valores",
];

const sanitizePermissions = (value) => {
  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((p) => STAFF_PERMISSIONS.includes(p)))];
};

const hashStaffPassword = (password, salt = crypto.randomBytes(16).toString("hex")) => ({
  salt,
  hash: crypto.scryptSync(String(password), salt, 64).toString("hex"),
});

const verifyStaffPassword = (password, salt, hash) => {
  try {
    const candidate = Buffer.from(hashStaffPassword(password, salt).hash, "hex");
    const stored = Buffer.from(String(hash), "hex");
    return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
  } catch {
    return false;
  }
};

// ---------- Senhas de clientes ----------
// Guardadas como "scrypt$<salt>$<hash>". Senhas antigas em texto puro ainda
// funcionam no login e são convertidas para hash (no login e na migração do
// início do servidor).
const CUSTOMER_HASH_PREFIX = "scrypt$";

const isHashedCustomerPassword = (stored) =>
  typeof stored === "string" && stored.startsWith(CUSTOMER_HASH_PREFIX);

const hashCustomerPassword = (password) => {
  const { salt, hash } = hashStaffPassword(password);
  return `${CUSTOMER_HASH_PREFIX}${salt}$${hash}`;
};

const verifyCustomerPassword = (password, stored) => {
  if (!stored) return false;
  if (isHashedCustomerPassword(stored)) {
    const [, salt, hash] = String(stored).split("$");
    return verifyStaffPassword(password, salt, hash);
  }
  // Legado (texto puro): comparação em tempo constante
  const a = Buffer.from(String(password));
  const b = Buffer.from(String(stored));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Dados do cliente que podem sair do servidor: nunca a senha.
const sanitizeUser = (user) => {
  if (!user) return user;
  const { password, ...rest } = user;
  return {
    ...rest,
    historico: parseJSON(rest.historico),
  };
};

// Converte para hash as senhas de clientes ainda em texto puro.
const migrateCustomerPasswords = async () => {
  try {
    if (!(await db.schema.hasColumn("users", "password"))) return;
    const rows = await db("users")
      .select("id", "password")
      .whereNotNull("password")
      .whereNot("password", "")
      .whereNot("password", "like", `${CUSTOMER_HASH_PREFIX}%`);
    for (const row of rows) {
      await db("users")
        .where({ id: row.id })
        .update({ password: hashCustomerPassword(row.password) });
      // Libera o event loop entre os hashes
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (rows.length) {
      console.log(`🔐 ${rows.length} senha(s) de cliente convertida(s) para hash`);
    }
  } catch (err) {
    console.error("⚠️ Erro ao migrar senhas de clientes:", err);
  }
};

const normalizeUsername = (value) =>
  String(value || "")
    .trim()
    .toLowerCase();

const normalizeEmail = (value) =>
  String(value || "")
    .trim()
    .toLowerCase();

const isEmailLike = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ""));

// Funcionário pelo usuário ou pelo e-mail (sem diferenciar maiúsculas).
const findStaffByLogin = (login) => {
  const value = normalizeUsername(login);
  if (!value) return null;
  return db("staff_users")
    .where({ username: value })
    .orWhereRaw("lower(email) = ?", [value])
    .first();
};

// Valida/normaliza o e-mail do funcionário; "" = sem e-mail.
const checkStaffEmail = async (rawEmail, currentId) => {
  const email = normalizeEmail(rawEmail);
  if (!email) return { email: null };
  if (!isEmailLike(email)) return { error: "E-mail inválido." };
  const query = db("staff_users").whereRaw("lower(email) = ?", [email]);
  if (currentId) query.whereNot({ id: currentId });
  const exists = await query.first();
  if (exists) return { error: "Este e-mail já está em uso por outro funcionário." };
  return { email };
};

const toPublicStaff = (row) => ({
  id: row.id,
  name: row.name,
  username: row.username,
  email: row.email || null,
  permissions: sanitizePermissions(row.permissions),
  active: row.active === true || row.active === 1 || row.active === "1",
  createdAt: row.createdAt || null,
  updatedAt: row.updatedAt || null,
  lastLoginAt: row.lastLoginAt || null,
});

const authorizeAdmin = async (req, res, next) => {
  if (req.user.role !== "admin") {
    return res
      .status(403)
      .json({ error: "Acesso negado. Requer permissão de administrador." });
  }
  // Token de funcionário: confere no banco a cada requisição, para que
  // desativar o login ou mudar as abas valha na hora.
  if (req.user.staffId) {
    try {
      const staff = await db("staff_users").where({ id: req.user.staffId }).first();
      const publicStaff = staff ? toPublicStaff(staff) : null;
      if (!publicStaff || !publicStaff.active) {
        return res
          .status(401)
          .json({ error: "Login de funcionário desativado ou removido." });
      }
      req.user.isMaster = false;
      req.user.permissions = publicStaff.permissions;
      req.user.name = publicStaff.name;
    } catch (err) {
      console.error("Erro ao validar funcionário:", err);
      return res.status(500).json({ error: "Erro ao validar acesso." });
    }
  } else {
    req.user.isMaster = true;
  }
  next();
};

// Só o admin master (senha ADMIN_PASSWORD), nunca um funcionário.
const authorizeMaster = (req, res, next) => {
  if (!req.user.isMaster) {
    return res
      .status(403)
      .json({ error: "Apenas o administrador master pode fazer isso." });
  }
  next();
};

// Master sempre passa; funcionário precisa ter a aba liberada.
const requireStaffPermission = (permission) => (req, res, next) => {
  if (req.user.isMaster) return next();
  if ((req.user.permissions || []).includes(permission)) return next();
  return res.status(403).json({ error: "Seu login não tem acesso a esta área." });
};

// --- Login de funcionário (usuário + senha próprios) ---
app.post("/api/auth/staff-login", async (req, res) => {
  const username = normalizeUsername(req.body?.username);
  const password = String(req.body?.password || "");
  if (!username || !password) {
    return res
      .status(400)
      .json({ success: false, message: "Usuário e senha são obrigatórios" });
  }
  if (!JWT_SECRET) {
    return res
      .status(500)
      .json({ success: false, message: "Erro de configuração no servidor." });
  }
  try {
    const staff = await findStaffByLogin(username);
    if (!staff || !verifyStaffPassword(password, staff.passwordSalt, staff.passwordHash)) {
      return res
        .status(401)
        .json({ success: false, message: "Usuário ou senha inválidos" });
    }
    const publicStaff = toPublicStaff(staff);
    if (!publicStaff.active) {
      return res
        .status(403)
        .json({ success: false, message: "Este login está desativado." });
    }
    await db("staff_users")
      .where({ id: staff.id })
      .update({ lastLoginAt: new Date().toISOString() });
    const token = jwt.sign(
      { role: "admin", staffId: staff.id, name: staff.name },
      JWT_SECRET,
      { expiresIn: "8h" },
    );
    console.log(`✅ Login de funcionário: ${username}`);
    res.json({ success: true, token, staff: publicStaff });
  } catch (err) {
    console.error("Erro no login de funcionário:", err);
    res.status(500).json({ success: false, message: "Erro ao fazer login." });
  }
});

// Quem está logado no painel e quais abas pode ver.
app.get("/api/auth/me", authenticateToken, authorizeAdmin, (req, res) => {
  if (req.user.isMaster) {
    return res.json({ master: true, name: "Administrador", permissions: STAFF_PERMISSIONS });
  }
  res.json({
    master: false,
    staffId: req.user.staffId,
    name: req.user.name,
    permissions: req.user.permissions,
  });
});

app.get(
  "/api/admin/staff",
  authenticateToken,
  authorizeAdmin,
  authorizeMaster,
  async (req, res) => {
    try {
      const rows = await db("staff_users").orderBy("name", "asc");
      res.json({ staff: rows.map(toPublicStaff), permissions: STAFF_PERMISSIONS });
    } catch (err) {
      console.error("Erro ao listar funcionários:", err);
      res.status(500).json({ error: "Erro ao listar funcionários" });
    }
  },
);

app.post(
  "/api/admin/staff",
  authenticateToken,
  authorizeAdmin,
  authorizeMaster,
  async (req, res) => {
    const name = String(req.body?.name || "").trim();
    const username = normalizeUsername(req.body?.username);
    const password = String(req.body?.password || "");
    if (!name) return res.status(400).json({ error: "Informe o nome." });
    if (!/^[a-z0-9._-]{3,40}$/.test(username)) {
      return res.status(400).json({
        error: "Usuário deve ter 3 a 40 caracteres (letras, números, ponto, - ou _).",
      });
    }
    if (password.length < 4) {
      return res.status(400).json({ error: "A senha deve ter pelo menos 4 caracteres." });
    }
    try {
      const exists = await db("staff_users").where({ username }).first();
      if (exists) return res.status(409).json({ error: "Este usuário já existe." });
      const emailCheck = await checkStaffEmail(req.body?.email);
      if (emailCheck.error) return res.status(409).json({ error: emailCheck.error });
      const { salt, hash } = hashStaffPassword(password);
      const now = new Date().toISOString();
      const row = {
        id: `staff_${crypto.randomUUID()}`,
        name,
        username,
        email: emailCheck.email,
        passwordHash: hash,
        passwordSalt: salt,
        permissions: JSON.stringify(sanitizePermissions(req.body?.permissions)),
        active: req.body?.active === false ? false : true,
        createdAt: now,
        updatedAt: now,
      };
      await db("staff_users").insert(row);
      res.status(201).json({ staff: toPublicStaff(row) });
    } catch (err) {
      console.error("Erro ao criar funcionário:", err);
      res.status(500).json({ error: "Erro ao criar funcionário" });
    }
  },
);

app.put(
  "/api/admin/staff/:id",
  authenticateToken,
  authorizeAdmin,
  authorizeMaster,
  async (req, res) => {
    try {
      const current = await db("staff_users").where({ id: req.params.id }).first();
      if (!current) return res.status(404).json({ error: "Funcionário não encontrado." });

      const updates = { updatedAt: new Date().toISOString() };
      if (req.body?.name !== undefined) {
        const name = String(req.body.name).trim();
        if (!name) return res.status(400).json({ error: "Informe o nome." });
        updates.name = name;
      }
      if (req.body?.username !== undefined) {
        const username = normalizeUsername(req.body.username);
        if (!/^[a-z0-9._-]{3,40}$/.test(username)) {
          return res.status(400).json({
            error: "Usuário deve ter 3 a 40 caracteres (letras, números, ponto, - ou _).",
          });
        }
        if (username !== current.username) {
          const exists = await db("staff_users").where({ username }).first();
          if (exists) return res.status(409).json({ error: "Este usuário já existe." });
        }
        updates.username = username;
      }
      if (req.body?.email !== undefined) {
        const emailCheck = await checkStaffEmail(req.body.email, current.id);
        if (emailCheck.error) return res.status(409).json({ error: emailCheck.error });
        updates.email = emailCheck.email;
      }
      if (req.body?.password) {
        const password = String(req.body.password);
        if (password.length < 4) {
          return res
            .status(400)
            .json({ error: "A senha deve ter pelo menos 4 caracteres." });
        }
        const { salt, hash } = hashStaffPassword(password);
        updates.passwordHash = hash;
        updates.passwordSalt = salt;
      }
      if (req.body?.permissions !== undefined) {
        updates.permissions = JSON.stringify(sanitizePermissions(req.body.permissions));
      }
      if (req.body?.active !== undefined) {
        updates.active = Boolean(req.body.active);
      }
      await db("staff_users").where({ id: current.id }).update(updates);
      const updated = await db("staff_users").where({ id: current.id }).first();
      res.json({ staff: toPublicStaff(updated) });
    } catch (err) {
      console.error("Erro ao atualizar funcionário:", err);
      res.status(500).json({ error: "Erro ao atualizar funcionário" });
    }
  },
);

app.delete(
  "/api/admin/staff/:id",
  authenticateToken,
  authorizeAdmin,
  authorizeMaster,
  async (req, res) => {
    try {
      const deleted = await db("staff_users").where({ id: req.params.id }).del();
      if (!deleted) return res.status(404).json({ error: "Funcionário não encontrado." });
      res.json({ success: true });
    } catch (err) {
      console.error("Erro ao excluir funcionário:", err);
      res.status(500).json({ error: "Erro ao excluir funcionário" });
    }
  },
);

const authorizeKitchen = (req, res, next) => {
  if (req.user.role !== "kitchen" && req.user.role !== "admin") {
    return res.status(403).json({
      error: "Acesso negado. Requer permissão da cozinha ou de administrador.",
    });
  }
  next();
};

// Relatório de gestão para admin (usa a mesma base de cálculo do superadmin)

// Histórico de movimentações de estoque (backend)
app.get(
  "/api/admin/stock-movements",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    try {
      const { start, end, productId } = req.query;
      let query = db("stock_movements").orderBy("created_at", "desc");
      if (start) query = query.where("created_at", ">=", start);
      if (end) query = query.where("created_at", "<=", end);
      if (productId) query = query.where({ productId });
      const movements = await query.limit(500);
      res.json(movements);
    } catch (e) {
      console.error("❌ Erro ao buscar movimentações de estoque:", e);
      res.status(500).json({ error: "Erro ao buscar movimentações" });
    }
  },
);

app.post(
  "/api/admin/release-reserved-stock",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    try {
      const reservedProducts = await db("products")
        .select("id", "name", "stock", "stock_reserved")
        .where("stock_reserved", ">", 0);

      const releasedUnits = reservedProducts.reduce(
        (sum, product) => sum + (Number(product.stock_reserved) || 0),
        0,
      );

      if (reservedProducts.length > 0) {
        await db("products")
          .where("stock_reserved", ">", 0)
          .update({ stock_reserved: 0 });
      }

      console.log(
        `🔓 [ADMIN] Estoque reservado liberado: ${releasedUnits} unidade(s) em ${reservedProducts.length} produto(s)`,
      );

      res.json({
        success: true,
        message: "Estoque reservado liberado com sucesso.",
        affectedProducts: reservedProducts.length,
        releasedUnits,
        products: reservedProducts.map((product) => ({
          id: product.id,
          name: product.name,
          stock: product.stock,
          reservedBefore: Number(product.stock_reserved) || 0,
          reservedAfter: 0,
        })),
      });
    } catch (e) {
      console.error("❌ Erro ao liberar estoque reservado:", e);
      res.status(500).json({ error: "Erro ao liberar estoque reservado" });
    }
  },
);

// Libera a reserva do que falta entregar de um pedido e marca os itens como
// sem reserva, para a entrega depois baixar só o estoque (ver isItemReserved).
app.post(
  "/api/admin/orders/:id/release-reservation",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    try {
      const result = await db.transaction(async (trx) => {
        const order = await trx("orders").where({ id: req.params.id }).first();
        if (!order) {
          const notFound = new Error("Pedido não encontrado.");
          notFound.status = 404;
          throw notFound;
        }

        const released = [];
        const updatedItems = [];
        for (const item of parseJSON(order.items)) {
          if (!isItemReserved(item)) {
            updatedItems.push(item);
            continue;
          }

          const quantity = Number(item.quantity) || 0;
          const stillReserved = Math.max(
            0,
            quantity - Math.min(quantity, getItemStockDeducted(order, item)),
          );
          const product = await trx("products").where({ id: item.id }).first();

          if (stillReserved > 0 && product && product.stock !== null) {
            const currentReserved = Number(product.stock_reserved) || 0;
            const newReserved = Math.max(0, currentReserved - stillReserved);
            await trx("products")
              .where({ id: item.id })
              .update({ stock_reserved: newReserved });
            released.push({
              id: item.id,
              name: item.name,
              quantity: currentReserved - newReserved,
              reservedBefore: currentReserved,
              reservedAfter: newReserved,
            });
            console.log(
              `🔓 [ADMIN] Reserva do pedido ${order.id} liberada: ${item.name} (${currentReserved} → ${newReserved})`,
            );
          }

          updatedItems.push({ ...item, reserved: false });
        }

        await trx("orders")
          .where({ id: order.id })
          .update({ items: JSON.stringify(updatedItems) });

        return { released, items: updatedItems };
      });

      res.json({ success: true, ...result });
    } catch (e) {
      if (e.status) {
        return res.status(e.status).json({ success: false, message: e.message });
      }
      console.error("❌ Erro ao liberar reserva do pedido:", e);
      res.status(500).json({ error: "Erro ao liberar reserva do pedido" });
    }
  },
);

app.get(
  "/api/admin/management-report",
  authenticateToken,
  authorizeAdmin,
  requireStaffPermission("gestao"),
  async (req, res) => {
    try {
      const startAtRaw =
        typeof req.query.startAt === "string" ? req.query.startAt.trim() : "";
      const endAtRaw =
        typeof req.query.endAt === "string" ? req.query.endAt.trim() : "";

      if ((startAtRaw && !endAtRaw) || (!startAtRaw && endAtRaw)) {
        return res.status(400).json({
          error: "Informe a data inicial e final para aplicar o filtro.",
        });
      }

      let startAt = "";
      let endAt = "";

      if (startAtRaw && endAtRaw) {
        const parsedStartAt = new Date(startAtRaw);
        const parsedEndAt = new Date(endAtRaw);

        if (
          Number.isNaN(parsedStartAt.getTime()) ||
          Number.isNaN(parsedEndAt.getTime())
        ) {
          return res.status(400).json({
            error: "Periodo informado invalido.",
          });
        }

        if (parsedStartAt > parsedEndAt) {
          return res.status(400).json({
            error: "A data inicial nao pode ser maior que a final.",
          });
        }

        startAt = parsedStartAt.toISOString();
        endAt = parsedEndAt.toISOString();
      }

      const applyOrderDateRange = (query) => {
        if (startAt) {
          query.where("timestamp", ">=", startAt);
        }
        if (endAt) {
          query.where("timestamp", "<=", endAt);
        }
        return query;
      };

      const applyReceivableDateRange = (query) => {
        if (startAt) {
          query.where("received_at", ">=", startAt);
        }
        if (endAt) {
          query.where("received_at", "<=", endAt);
        }
        return query;
      };

      const receivablePaymentStatuses = ["paid", "authorized", "approved"];
      const successfulPaymentStatuses = ["paid", "authorized", "approved"];
      const canceledPaymentStatuses = ["canceled", "cancelled", "rejected"];

      const applyVisibleHistoryFilter = (query) =>
        query.andWhere(function () {
          this.where("hiddenFromHistory", false).orWhereNull(
            "hiddenFromHistory",
          );
        });

      const isSuccessfulOrder = (order) =>
        successfulPaymentStatuses.includes(
          String(order.paymentStatus || "").toLowerCase(),
        );

      const isCanceledOrder = (order) => {
        const normalizedPaymentStatus = String(
          order.paymentStatus || "",
        ).toLowerCase();
        const normalizedOrderStatus = String(order.status || "").toLowerCase();

        return (
          canceledPaymentStatuses.includes(normalizedPaymentStatus) ||
          normalizedOrderStatus === "canceled"
        );
      };

      const normalizePaymentMethod = (method) => {
        const normalized = String(method || "")
          .toLowerCase()
          .trim();

        if (!normalized) {
          return { key: "outros", label: "Outros" };
        }

        if (normalized.includes("pix")) {
          return { key: "pix", label: "Pix" };
        }

        if (["cash", "dinheiro", "money"].includes(normalized)) {
          return { key: "cash", label: "Dinheiro" };
        }

        if (normalized === "cheque") {
          return { key: "cheque", label: "Cheque" };
        }

        if (normalized === "boleto" || normalized === "bolbradesco") {
          return { key: "boleto", label: "Boleto" };
        }

        const debitMethods = new Set([
          "debit",
          "debito",
          "debit_card",
          "debvisa",
          "debmaster",
          "maestro",
        ]);

        if (debitMethods.has(normalized) || normalized.includes("debit")) {
          return { key: "debit", label: "Cartao de Debito" };
        }

        const creditMethods = new Set([
          "credit",
          "credito",
          "credit_card",
          "visa",
          "master",
          "mastercard",
          "elo",
          "amex",
          "american_express",
          "hipercard",
          "diners",
          "discover",
          "jcb",
          "cabal",
          "tarshop",
        ]);

        if (creditMethods.has(normalized) || normalized.includes("credit")) {
          return { key: "credit", label: "Cartao de Credito" };
        }

        return { key: "outros", label: "Outros" };
      };

      const padNumber = (value) => String(value).padStart(2, "0");
      const formatDateKey = (date) =>
        `${date.getFullYear()}-${padNumber(date.getMonth() + 1)}-${padNumber(
          date.getDate(),
        )}`;
      const dailyLabelFormatter = new Intl.DateTimeFormat("pt-BR", {
        day: "2-digit",
        month: "2-digit",
      });
      const monthLabelFormatter = new Intl.DateTimeFormat("pt-BR", {
        month: "short",
        year: "2-digit",
      });
      const getWeekStart = (date) => {
        const weekStart = new Date(date);
        weekStart.setHours(0, 0, 0, 0);
        const dayOfWeek = (weekStart.getDay() + 6) % 7;
        weekStart.setDate(weekStart.getDate() - dayOfWeek);
        return weekStart;
      };
      const pushRevenuePoint = (map, key, payload) => {
        const current = map.get(key) || {
          label: payload.label,
          revenue: 0,
          orders: 0,
          sortKey: payload.sortKey,
        };

        current.revenue += payload.revenue;
        current.orders += 1;
        map.set(key, current);
      };

      const receivablesRows = await db("super_admin_receivables").select(
        "order_ids",
      );
      const alreadyProcessedIds = [];

      receivablesRows.forEach((row) => {
        if (!row?.order_ids) return;
        try {
          const ids = JSON.parse(row.order_ids);
          if (Array.isArray(ids)) {
            ids.forEach((id) => {
              if (id) {
                const normalizedId = String(id);
                alreadyProcessedIds.push(normalizedId);
              }
            });
          }
        } catch (e) {
          // Ignore linhas inválidas de histórico
        }
      });

      const paidOrders = await applyOrderDateRange(
        applyVisibleHistoryFilter(
          db("orders")
            .whereIn("paymentStatus", receivablePaymentStatuses)
            .select(
              "id",
              "items",
              "total",
              "timestamp",
              "paymentMethod",
              "paymentStatus",
              "status",
            ),
        ),
      );

      // Mantém a mesma regra do histórico para evitar divergência de KPI:
      // (paid/authorized/approved) OU pagamento presencial.
      const ordersInRange = await applyOrderDateRange(
        applyVisibleHistoryFilter(
          db("orders")
            .where(function () {
              this.whereIn("paymentStatus", successfulPaymentStatuses).orWhere(
                function () {
                  this.where("paymentType", "presencial");
                },
              );
            })
            .select(
              "id",
              "items",
              "total",
              "timestamp",
              "paymentMethod",
              "paymentSplits",
              "paymentStatus",
              "status",
              "paymentType",
            ),
        ),
      );

      const processedOrderIdsSet = new Set(alreadyProcessedIds);

      const pendingPaidOrders = paidOrders.filter(
        (order) => !processedOrderIdsSet.has(String(order.id)),
      );

      const productRows = await db("products").select(
        "id",
        "name",
        "priceRaw",
        "category",
        "stock",
        "minStock",
      );
      const productMetaMap = new Map();

      productRows.forEach((product) => {
        const productId = String(product.id);
        productMetaMap.set(productId, {
          name: product.name || "Produto",
          unitCost: Number(product.priceRaw) || 0,
          category: product.category || "Outros",
          stock:
            product.stock === null || product.stock === undefined
              ? null
              : Number(product.stock),
          minStock: Number(product.minStock) || 0,
        });
      });

      const productSales = new Map();
      const analyticsProductSales = new Map();
      const incomingStockByProductId = new Map();
      const allTimeStockTotalsByProductId = new Map();
      const categorySalesMap = new Map();
      const paymentDistributionMap = new Map();
      const dailyRevenueMap = new Map();
      const weeklyRevenueMap = new Map();
      const monthlyRevenueMap = new Map();

      let incomingStockQuery = db("stock_movements")
        .select("productId")
        .sum("quantity as totalIncoming")
        .where("quantity", ">", 0)
        .groupBy("productId");
      if (startAt) {
        incomingStockQuery = incomingStockQuery.where("created_at", ">=", startAt);
      }
      if (endAt) {
        incomingStockQuery = incomingStockQuery.where("created_at", "<=", endAt);
      }

      const incomingStockRows = await incomingStockQuery;
      incomingStockRows.forEach((row) => {
        incomingStockByProductId.set(
          String(row.productId),
          Number(row.totalIncoming) || 0,
        );
      });

      const allTimeStockRows = await db("stock_movements")
        .select("productId")
        .sum({
          totalIncoming: db.raw(
            "CASE WHEN quantity > 0 THEN quantity ELSE 0 END",
          ),
          totalOutgoing: db.raw(
            "CASE WHEN quantity < 0 THEN ABS(quantity) ELSE 0 END",
          ),
        })
        .groupBy("productId");

      allTimeStockRows.forEach((row) => {
        allTimeStockTotalsByProductId.set(String(row.productId), {
          totalIncoming: Number(row.totalIncoming) || 0,
          totalOutgoing: Number(row.totalOutgoing) || 0,
        });
      });


      const normalizeAnalyticsText = (value) =>
        String(value || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .replace(/\s+/g, " ")
          .trim();
      let totalRevenue = 0;
      let totalItemsSold = 0;

      const calculatePeriodDays = () => {
        if (startAt && endAt) {
          const ms = new Date(endAt).getTime() - new Date(startAt).getTime();
          return Math.max(1, Math.floor(ms / (24 * 60 * 60 * 1000)) + 1);
        }

        if (paidOrders.length === 0) {
          return 1;
        }

        const validTimestamps = paidOrders
          .map((order) => new Date(order.timestamp).getTime())
          .filter((value) => Number.isFinite(value));

        if (validTimestamps.length === 0) {
          return 1;
        }

        const minTimestamp = Math.min(...validTimestamps);
        const maxTimestamp = Math.max(...validTimestamps);
        const rangeInDays =
          Math.floor((maxTimestamp - minTimestamp) / (24 * 60 * 60 * 1000)) + 1;

        return Math.max(1, rangeInDays);
      };

      const periodDays = calculatePeriodDays();

      const getUnitCostByItem = (item) => {
        if (item.precoBrutoFixo) return Number(item.precoBruto) || 0;
        const prodId = item.productId || item.id;
        if (!prodId) return 0;
        const meta = productMetaMap.get(String(prodId));
        return meta ? meta.unitCost : 0;
      };

      const calculateOrderValueToReceive = (orderItems) => {
        let orderValue = 0;
        orderItems.forEach((item) => {
          const quantity = Number(item.quantity) || 1;
          const salePrice = Number(item.price) || 0;
          const unitCost = getUnitCostByItem(item);
          orderValue += (salePrice - unitCost) * quantity;
        });
        return orderValue;
      };

      const totalToPayGiraKids = pendingPaidOrders.reduce((sum, order) => {
        const parsedItems = parseJSON(order.items);
        const orderItems = Array.isArray(parsedItems) ? parsedItems : [];
        return sum + calculateOrderValueToReceive(orderItems);
      }, 0);

      const successfulOrdersCount =
        ordersInRange.filter(isSuccessfulOrder).length;
      const canceledOrdersCount = ordersInRange.filter(isCanceledOrder).length;
      const pendingOrdersCount = Math.max(
        0,
        ordersInRange.length - successfulOrdersCount - canceledOrdersCount,
      );

      ordersInRange.forEach((order) => {
        totalRevenue += parseFloat(order.total) || 0;

        const orderDate = new Date(order.timestamp);
        const orderRevenue = parseFloat(order.total) || 0;
        // Pagamento mesclado: cada forma recebe a sua parte do valor
        const parsedSplits = parseJSON(order.paymentSplits);
        const paymentParts =
          Array.isArray(parsedSplits) && parsedSplits.length > 0
            ? parsedSplits.map((split) => ({
                method: split.method,
                amount: Number(split.amount) || 0,
              }))
            : [{ method: order.paymentMethod, amount: orderRevenue }];

        paymentParts.forEach((part) => {
          const paymentMethod = normalizePaymentMethod(part.method);
          const paymentDistribution = paymentDistributionMap.get(
            paymentMethod.key,
          ) || {
            method: paymentMethod.key,
            name: paymentMethod.label,
            orders: 0,
            revenue: 0,
          };

          paymentDistribution.orders += 1;
          paymentDistribution.revenue += part.amount;
          paymentDistributionMap.set(paymentMethod.key, paymentDistribution);
        });

        if (!Number.isNaN(orderDate.getTime())) {
          const dailyKey = formatDateKey(orderDate);
          pushRevenuePoint(dailyRevenueMap, dailyKey, {
            label: dailyLabelFormatter.format(orderDate),
            revenue: orderRevenue,
            sortKey: new Date(`${dailyKey}T00:00:00`).getTime(),
          });

          const weekStart = getWeekStart(orderDate);
          const weekEnd = new Date(weekStart);
          weekEnd.setDate(weekEnd.getDate() + 6);
          const weeklyKey = formatDateKey(weekStart);
          pushRevenuePoint(weeklyRevenueMap, weeklyKey, {
            label: `${dailyLabelFormatter.format(weekStart)} - ${dailyLabelFormatter.format(weekEnd)}`,
            revenue: orderRevenue,
            sortKey: weekStart.getTime(),
          });

          const monthStart = new Date(
            orderDate.getFullYear(),
            orderDate.getMonth(),
            1,
          );
          const monthlyKey = `${monthStart.getFullYear()}-${padNumber(monthStart.getMonth() + 1)}`;
          pushRevenuePoint(monthlyRevenueMap, monthlyKey, {
            label: monthLabelFormatter
              .format(orderDate)
              .replace(".", "")
              .replace(" de ", "/"),
            revenue: orderRevenue,
            sortKey: monthStart.getTime(),
          });
        }

        const parsedItems = parseJSON(order.items);
        const orderItems = Array.isArray(parsedItems) ? parsedItems : [];

        orderItems.forEach((item) => {
          const quantity = Number(item.quantity) || 1;
          const salePrice = Number(item.price) || 0;
          const itemId = String(
            item.productId || item.id || item.name || "sem-id",
          );
          const itemMeta = productMetaMap.get(itemId);
          const itemName = item.name || itemMeta?.name || "Produto sem nome";
          const itemCategory = itemMeta?.category || item.category || "Outros";

          const unitCost = getUnitCostByItem(item);

          const itemRevenue = salePrice * quantity;
          const itemValueToReceive = (salePrice - unitCost) * quantity;

          totalItemsSold += quantity;

          const existing = productSales.get(itemId) || {
            productId: itemId,
            name: itemName,
            category: itemCategory,
            quantitySold: 0,
            revenue: 0,
            giraKidsValue: 0,
            stock: itemMeta?.stock ?? null,
            minStock: itemMeta?.minStock || 0,
          };

          existing.quantitySold += quantity;
          existing.revenue += itemRevenue;
          existing.giraKidsValue += itemValueToReceive;

          productSales.set(itemId, existing);

          const analyticsKey = [
            normalizeAnalyticsText(itemName),
            normalizeAnalyticsText(itemCategory || "Outros"),
          ].join("::");

          const analyticsExisting = analyticsProductSales.get(analyticsKey) || {
            productId: itemId,
            name: itemName,
            category: itemCategory,
            quantitySold: 0,
            revenue: 0,
          };

          analyticsExisting.quantitySold += quantity;
          analyticsExisting.revenue += itemRevenue;

          analyticsProductSales.set(analyticsKey, analyticsExisting);

          const categoryEntry = categorySalesMap.get(itemCategory) || {
            category: itemCategory,
            quantitySold: 0,
            revenue: 0,
          };

          categoryEntry.quantitySold += quantity;
          categoryEntry.revenue += itemRevenue;
          categorySalesMap.set(itemCategory, categoryEntry);
        });
      });

      const totalPaidRow = await applyReceivableDateRange(
        db("super_admin_receivables"),
      )
        .sum("amount as total")
        .first();

      const totalPaidToGiraKids = parseFloat(totalPaidRow?.total) || 0;
      const pendingToPay = Math.max(0, totalToPayGiraKids);
      const averageTicket = successfulOrdersCount
        ? totalRevenue / successfulOrdersCount
        : 0;
      const successRate = ordersInRange.length
        ? (successfulOrdersCount / ordersInRange.length) * 100
        : 0;
      const cancellationRate = ordersInRange.length
        ? (canceledOrdersCount / ordersInRange.length) * 100
        : 0;
      const pendingRate = ordersInRange.length
        ? (pendingOrdersCount / ordersInRange.length) * 100
        : 0;

      const products = Array.from(productSales.values())
        .sort(
          (a, b) => b.quantitySold - a.quantitySold || b.revenue - a.revenue,
        )
        .map((product) => ({
          ...product,
          revenue: Number(product.revenue.toFixed(2)),
          giraKidsValue: Number(product.giraKidsValue.toFixed(2)),
          stock:
            product.stock === null || product.stock === undefined
              ? null
              : Number(product.stock),
          minStock: Number(product.minStock) || 0,
        }));

      const quantitySoldByProductId = new Map(
        products.map((product) => [
          String(product.productId),
          Number(product.quantitySold) || 0,
        ]),
      );

      const stockIncomingByProduct = productRows
        .map((product) => {
          const productId = String(product.id);
          const totals = allTimeStockTotalsByProductId.get(productId) || {
            totalIncoming: 0,
            totalOutgoing: 0,
          };

          return {
            productId,
            name: product.name || "Produto",
            category: product.category || "Outros",
            quantityIncoming: incomingStockByProductId.get(productId) || 0,
            quantityOutgoing: quantitySoldByProductId.get(productId) || 0,
            totalIncoming: totals.totalIncoming,
            movementOutgoing: totals.totalOutgoing,
            stock:
              product.stock === null || product.stock === undefined
                ? null
                : Number(product.stock),
          };
        })
        .filter(
          (product) =>
            product.quantityIncoming > 0 || product.quantityOutgoing > 0,
        )
        .sort(
          (a, b) =>
            b.quantityIncoming - a.quantityIncoming ||
            b.quantityOutgoing - a.quantityOutgoing ||
            a.name.localeCompare(b.name, "pt-BR"),
        );

      const analyticsProducts = Array.from(analyticsProductSales.values())
        .sort(
          (a, b) => b.quantitySold - a.quantitySold || b.revenue - a.revenue,
        )
        .map((product) => ({
          ...product,
          revenue: Number(product.revenue.toFixed(2)),
        }));

      const topProductsByVolume = analyticsProducts
        .slice(0, 10)
        .map((product) => ({
          productId: product.productId,
          name: product.name,
          category: product.category || "Outros",
          quantitySold: product.quantitySold,
          revenue: Number(product.revenue.toFixed(2)),
        }));

      const totalRevenueForAbc = analyticsProducts.reduce(
        (sum, product) => sum + product.revenue,
        0,
      );
      let cumulativeShare = 0;
      const abcCurve = [...analyticsProducts]
        .sort((a, b) => b.revenue - a.revenue)
        .map((product, index) => {
          const revenueShare = totalRevenueForAbc
            ? (product.revenue / totalRevenueForAbc) * 100
            : 0;
          cumulativeShare += revenueShare;

          const normalizedCumulative = Math.min(100, cumulativeShare);
          let classification = "C";

          if (normalizedCumulative <= 80 || index === 0) {
            classification = "A";
          } else if (normalizedCumulative <= 95) {
            classification = "B";
          }

          return {
            productId: product.productId,
            name: product.name,
            category: product.category || "Outros",
            quantitySold: product.quantitySold,
            quantityIncoming: incomingStockByProductId.get(product.productId) || 0,
            totalIncoming:
              allTimeStockTotalsByProductId.get(product.productId)
                ?.totalIncoming || 0,
            totalOutgoing: product.quantitySold,
            revenue: Number(product.revenue.toFixed(2)),
            revenueShare: Number(revenueShare.toFixed(2)),
            cumulativeShare: Number(normalizedCumulative.toFixed(2)),
            classification,
          };
        });

      const totalCategoryRevenue = Array.from(categorySalesMap.values()).reduce(
        (sum, category) => sum + category.revenue,
        0,
      );
      const categoryPerformance = Array.from(categorySalesMap.values())
        .sort((a, b) => b.revenue - a.revenue)
        .map((category) => ({
          category: category.category,
          quantitySold: category.quantitySold,
          revenue: Number(category.revenue.toFixed(2)),
          revenueShare: Number(
            (totalCategoryRevenue
              ? (category.revenue / totalCategoryRevenue) * 100
              : 0
            ).toFixed(2),
          ),
        }));

      const soldByProductMap = new Map();
      products.forEach((product) => {
        soldByProductMap.set(product.productId, {
          quantitySold: product.quantitySold,
          revenue: product.revenue,
        });
      });

      const stockAlerts = [];
      productRows.forEach((product) => {
        const productId = String(product.id);
        const stock =
          product.stock === null || product.stock === undefined
            ? null
            : Number(product.stock);

        if (stock === null || Number.isNaN(stock)) {
          return;
        }

        const soldInfo = soldByProductMap.get(productId) || {
          quantitySold: 0,
          revenue: 0,
        };

        const minStock = Number(product.minStock) || 0;
        const averageDailySales = soldInfo.quantitySold / periodDays;
        const safetyStock = Math.max(
          minStock,
          Math.ceil(averageDailySales * 7),
        );
        const daysToStockout =
          averageDailySales > 0 ? stock / averageDailySales : null;

        let severity = "";
        if (stock <= minStock) {
          severity = "critical";
        } else if (
          stock <= safetyStock ||
          (daysToStockout !== null && daysToStockout <= 7)
        ) {
          severity = "warning";
        }

        if (!severity) {
          return;
        }

        const recommendedStock = Math.max(
          safetyStock,
          Math.ceil(averageDailySales * 14),
        );
        const suggestedPurchase = Math.max(0, recommendedStock - stock);

        stockAlerts.push({
          productId,
          name: product.name || "Produto",
          category: product.category || "Outros",
          stock,
          minStock,
          safetyStock,
          quantitySold: soldInfo.quantitySold,
          revenue: Number((soldInfo.revenue || 0).toFixed(2)),
          averageDailySales: Number(averageDailySales.toFixed(2)),
          daysToStockout:
            daysToStockout === null ? null : Number(daysToStockout.toFixed(1)),
          suggestedPurchase,
          severity,
        });
      });

      const severityOrder = {
        critical: 0,
        warning: 1,
      };
      stockAlerts.sort((a, b) => {
        const severityDiff =
          severityOrder[a.severity] - severityOrder[b.severity];
        if (severityDiff !== 0) return severityDiff;

        const daysA =
          a.daysToStockout === null
            ? Number.POSITIVE_INFINITY
            : a.daysToStockout;
        const daysB =
          b.daysToStockout === null
            ? Number.POSITIVE_INFINITY
            : b.daysToStockout;
        if (daysA !== daysB) return daysA - daysB;

        return a.stock - b.stock;
      });

      const sortRevenueSeries = (seriesMap) =>
        Array.from(seriesMap.values())
          .sort((a, b) => a.sortKey - b.sortKey)
          .map((item) => ({
            label: item.label,
            revenue: Number(item.revenue.toFixed(2)),
            orders: item.orders,
          }));

      const paymentDistribution = Array.from(paymentDistributionMap.values())
        .sort((a, b) => b.orders - a.orders || b.revenue - a.revenue)
        .map((item) => ({
          ...item,
          value: item.orders,
          revenue: Number(item.revenue.toFixed(2)),
        }));

      return res.json({
        success: true,
        summary: {
          totalOrders: successfulOrdersCount,
          totalOrderAttempts: ordersInRange.length,
          successfulOrders: successfulOrdersCount,
          canceledOrders: canceledOrdersCount,
          pendingOrders: pendingOrdersCount,
          totalItemsSold,
          totalRevenue: Number(totalRevenue.toFixed(2)),
          averageTicket: Number(averageTicket.toFixed(2)),
          successRate: Number(successRate.toFixed(2)),
          cancellationRate: Number(cancellationRate.toFixed(2)),
          pendingRate: Number(pendingRate.toFixed(2)),
          totalToPayGiraKids: Number(pendingToPay.toFixed(2)),
          totalPaidToGiraKids: Number(totalPaidToGiraKids.toFixed(2)),
          totalGiraKidsAccrued: Number(
            (pendingToPay + totalPaidToGiraKids).toFixed(2),
          ),
        },
        products,
        charts: {
          revenueEvolution: {
            daily: sortRevenueSeries(dailyRevenueMap),
            weekly: sortRevenueSeries(weeklyRevenueMap),
            monthly: sortRevenueSeries(monthlyRevenueMap),
          },
          paymentDistribution,
        },
        analytics: {
          periodDays,
          topProductsByVolume,
          abcCurve,
          categoryPerformance,
          stockIncomingByProduct,
          stockAlerts,
        },
        filters: {
          startAt: startAt || null,
          endAt: endAt || null,
        },
        generatedAt: new Date().toISOString(),
      });
    } catch (error) {
      console.error("❌ Erro ao gerar relatório de gestão:", error);
      return res.status(500).json({
        error: "Erro ao gerar relatório de gestão",
        message: error.message,
      });
    }
  },
);

// CRUD de Produtos (Admin)

app.get(
  "/api/products",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    try {
      const products = await db("products").select("*").orderBy("id");
      res.json(
        products.map((p) => {
          const parsedImages = parseJSON(p.images);
          const normalizedImages =
            Array.isArray(parsedImages) && parsedImages.length > 0
              ? parsedImages
              : p.imageUrl
                ? [p.imageUrl]
                : [];

          return {
            ...p,
            imageUrl: normalizedImages[0] || p.imageUrl || null,
            images: normalizedImages,
            videos: getProductVideos(p),
            media: getProductMedia(p, normalizedImages),
          };
        }),
      );
    } catch (e) {
      console.error("Erro ao buscar todos os produtos:", e);
      res.status(500).json({ error: "Erro ao buscar produtos" });
    }
  },
);

app.post(
  "/api/products",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    applyMediaToProductBody(req.body);
    const {
      id,
      name,
      price,
      priceRaw,
      category,
      imageUrl,
      images,
      videoUrl,
      videos,
      media,
      popular,
      stock,
      minStock,
    } = req.body;

    if (!name || !price || !category) {
      return res
        .status(400)
        .json({ error: "Nome, preço e categoria são obrigatórios" });
    }

    try {
      const normalizedImages = Array.isArray(images)
        ? images
            .map((url) => (typeof url === "string" ? url.trim() : ""))
            .filter((url) => !!url)
        : [];
      const primaryImage =
        imageUrl || normalizedImages[0] || "https://picsum.photos/400/300";

      const newProduct = {
        id: id || `prod_${Date.now()}`,
        name,
        price: parseFloat(price),
        priceRaw: priceRaw !== undefined ? parseFloat(priceRaw) : 0,
        category,
        imageUrl: primaryImage,
        images: JSON.stringify(
          normalizedImages.length > 0 ? normalizedImages : [primaryImage],
        ),
        videos: JSON.stringify(normalizeVideoList(videos)),
        media: media ? JSON.stringify(media) : null,
        videoUrl: normalizeVideoList(videos)[0] || videoUrl || "",
        popular: popular || false,
        stock: stock !== undefined ? parseInt(stock) : null, // null = ilimitado
        minStock: minStock !== undefined ? parseInt(minStock) : 0,
        quantidadeVenda:
          req.body.quantidadeVenda !== undefined
            ? parseInt(req.body.quantidadeVenda)
            : 1,
      };

      await db("products").insert(newProduct);
      res.status(201).json({
        ...newProduct,
        images: parseJSON(newProduct.images),
        videos: getProductVideos(newProduct),
        media: getProductMedia(newProduct, parseJSON(newProduct.images)),
        isAvailable: newProduct.stock === null || newProduct.stock > 0,
      });
    } catch (e) {
      console.error("Erro ao criar produto:", e);
      res.status(500).json({ error: "Erro ao criar produto" });
    }
  },
);

app.put(
  "/api/products/:id",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    const { id } = req.params;
    applyMediaToProductBody(req.body);
    const {
      name,
      price,
      priceRaw,
      category,
      imageUrl,
      images,
      videoUrl,
      videos,
      media,
      popular,
      stock,
      stockDelta,
      minStock,
      active,
    } = req.body;
    // stockDelta soma/subtrai do estoque atual no banco. Preferível a `stock`
    // absoluto, que vindo de uma tela aberta há tempo apaga vendas no meio.
    const delta =
      stockDelta !== undefined && stockDelta !== null
        ? parseInt(stockDelta)
        : 0;

    try {
      // MULTI-TENANCY: Busca produto apenas da loja específica
      const exists = await db("products").where({ id }).first();
      if (!exists) {
        return res
          .status(404)
          .json({ error: "Produto não encontrado nesta loja" });
      }

      const updates = {};
      if (name !== undefined) updates.name = name;
      if (price !== undefined) updates.price = parseFloat(price);
      if (priceRaw !== undefined) updates.priceRaw = parseFloat(priceRaw);
      if (category !== undefined) updates.category = category;
      if (imageUrl !== undefined) {
        updates.imageUrl = imageUrl;
      }
      if (images !== undefined) {
        const normalizedImages = Array.isArray(images)
          ? images
              .map((url) => (typeof url === "string" ? url.trim() : ""))
              .filter((url) => !!url)
          : [];
        updates.images = JSON.stringify(normalizedImages);
        updates.imageUrl = normalizedImages[0] || imageUrl || "";
      }
      if (videoUrl !== undefined) updates.videoUrl = videoUrl;
      if (videos !== undefined) {
        const normalizedVideos = normalizeVideoList(videos);
        updates.videos = JSON.stringify(normalizedVideos);
        updates.videoUrl = normalizedVideos[0] || "";
      }
      if (media !== undefined) {
        updates.media = JSON.stringify(media);
      } else if (images !== undefined || videos !== undefined) {
        // Listas trocadas sem a ordem: volta a ordem padrão (fotos, vídeos)
        updates.media = null;
      }
      if (popular !== undefined) updates.popular = popular;
      if (stock !== undefined)
        updates.stock = stock === null ? null : parseInt(stock);

      if (minStock !== undefined) updates.minStock = parseInt(minStock);
      if (active !== undefined) updates.active = !!active;

      if (req.body.quantidadeVenda !== undefined)
        updates.quantidadeVenda = parseInt(req.body.quantidadeVenda);
      const applyDelta =
        Number.isFinite(delta) && delta !== 0 && stock === undefined;
      if (applyDelta && exists.stock === null) {
        return res
          .status(400)
          .json({ error: "Produto com estoque ilimitado não aceita ajuste." });
      }
      // Só atualiza se houver campos para atualizar
      if (Object.keys(updates).length === 0 && !applyDelta) {
        return res.status(400).json({ error: "Nenhum campo para atualizar." });
      }
      if (Object.keys(updates).length > 0) {
        await db("products").where({ id }).update(updates);
      }

      if (applyDelta) {
        await db("products").where({ id }).increment("stock", delta);
        const after = await db("products").where({ id }).first();
        await logStockMovement({
          productId: id,
          productName: exists.name,
          quantity: delta,
          type: "manual",
          stockBefore: Number(after.stock) - delta,
          stockAfter: Number(after.stock),
        });
      }

      // Registra movimentação manual de estoque se o campo stock foi alterado
      if (stock !== undefined && exists.stock !== null) {
        const oldStock = Number(exists.stock) || 0;
        const newStockVal = stock === null ? null : parseInt(stock);
        if (newStockVal !== null && newStockVal !== oldStock) {
          await logStockMovement({
            productId: id,
            productName: exists.name,
            quantity: newStockVal - oldStock,
            type: "manual",
            stockBefore: oldStock,
            stockAfter: newStockVal,
          });
        }
      }

      const updated = await db("products").where({ id }).first();
      res.json({
        ...updated,
        images: (() => {
          const parsedImages = parseJSON(updated.images);
          if (Array.isArray(parsedImages) && parsedImages.length > 0) {
            return parsedImages;
          }
          return updated.imageUrl ? [updated.imageUrl] : [];
        })(),
        videos: getProductVideos(updated),
        media: getProductMedia(
          updated,
          (() => {
            const parsedImages = parseJSON(updated.images);
            if (Array.isArray(parsedImages) && parsedImages.length > 0) {
              return parsedImages;
            }
            return updated.imageUrl ? [updated.imageUrl] : [];
          })(),
        ),
        price: parseFloat(updated.price),
        isAvailable: updated.stock === null || updated.stock > 0,
      });
    } catch (e) {
      console.error("Erro ao atualizar produto:", e);
      res.status(500).json({ error: "Erro ao atualizar produto" });
    }
  },
);

app.delete(
  "/api/products/:id",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    const { id } = req.params;

    try {
      // MULTI-TENANCY: Busca produto apenas da loja específica
      const exists = await db("products").where({ id }).first();
      if (!exists) {
        return res
          .status(404)
          .json({ error: "Produto não encontrado nesta loja" });
      }

      // MULTI-TENANCY: Deleta apenas se pertencer à loja
      await db("products").where({ id }).del();
      res.json({ success: true, message: "Produto deletado com sucesso" });
    } catch (e) {
      console.error("Erro ao deletar produto:", e);
      res.status(500).json({ error: "Erro ao deletar produto" });
    }
  },
);

// ========== CRUD DE CATEGORIAS (Single-tenant) ==========

// Listar categorias
app.get("/api/categories", async (req, res) => {
  try {
    const categories = await db("categories")
      .select("id", "name", "icon", "order", "created_at")
      .orderBy("order", "asc")
      .orderBy("name", "asc");
    res.json(categories);
  } catch (e) {
    console.error("❌ Erro ao buscar categorias:", e);
    res.status(500).json({ error: "Erro ao buscar categorias" });
  }
});

// Criar nova categoria
app.post(
  "/api/categories",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    const { name, icon, order } = req.body;
    if (!name) {
      return res.status(400).json({ error: "Nome da categoria é obrigatório" });
    }
    try {
      // Verifica se categoria já existe
      const exists = await db("categories")
        .where({ name: name.trim() })
        .first();
      if (exists) {
        return res.status(409).json({
          error: "Categoria já existe",
          category: exists,
        });
      }
      const newCategory = {
        id: `cat_${Date.now()}`,
        name: name.trim(),
        icon: icon || "📦",
        order: order || 0,
      };
      await db("categories").insert(newCategory);
      res.status(201).json(newCategory);
    } catch (e) {
      console.error("❌ Erro ao criar categoria:", e);
      res.status(500).json({ error: "Erro ao criar categoria" });
    }
  },
);

// Atualizar categoria
app.put(
  "/api/categories/:id",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    const { id } = req.params;
    const { name, icon, order } = req.body;
    try {
      // Verifica se categoria existe
      const exists = await db("categories").where({ id }).first();
      if (!exists) {
        return res.status(404).json({ error: "Categoria não encontrada" });
      }
      const updates = {};
      if (name !== undefined) updates.name = name.trim();
      if (icon !== undefined) updates.icon = icon;
      if (order !== undefined) updates.order = order;
      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: "Nenhum campo para atualizar" });
      }
      await db("categories").where({ id }).update(updates);
      const updated = await db("categories").where({ id }).first();
      res.json(updated);
    } catch (e) {
      console.error("❌ Erro ao atualizar categoria:", e);
      res.status(500).json({ error: "Erro ao atualizar categoria" });
    }
  },
);

// Deletar categoria
app.delete(
  "/api/categories/:id",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    const { id } = req.params;
    try {
      // Verifica se categoria existe
      const exists = await db("categories").where({ id }).first();
      if (!exists) {
        return res.status(404).json({ error: "Categoria não encontrada" });
      }
      // Verifica se há produtos usando essa categoria
      const productsCount = await db("products")
        .where({ category: exists.name })
        .count("id as count")
        .first();
      if (Number(productsCount.count) > 0) {
        return res.status(409).json({
          error: `Não é possível deletar. Existem ${productsCount.count} produtos usando esta categoria.`,
          productsCount: Number(productsCount.count),
        });
      }
      await db("categories").where({ id }).del();
      res.json({ success: true, message: "Categoria deletada com sucesso" });
    } catch (e) {
      console.error("❌ Erro ao deletar categoria:", e);
      res.status(500).json({ error: "Erro ao deletar categoria" });
    }
  },
);

// ========== CRUD DE BANNERS DA HOME ==========

const BANNER_COLUMNS = [
  "id",
  "image",
  "alt",
  "buttonLabel",
  "category",
  "query",
  "order",
  "active",
  "created_at",
];

// Normaliza o registro do banco para o formato consumido pelo frontend.
// O sqlite guarda boolean como 0/1, então `active` é convertido aqui.
const serializeBanner = (banner) => ({
  ...banner,
  active: Boolean(banner.active),
});

// Listar banners ativos (público — usado pelo carrossel da home)
app.get("/api/banners", async (req, res) => {
  try {
    const banners = await db("banners")
      .select(BANNER_COLUMNS)
      .where({ active: true })
      .orderBy("order", "asc")
      .orderBy("created_at", "asc");
    res.json(banners.map(serializeBanner));
  } catch (e) {
    console.error("❌ Erro ao buscar banners:", e);
    res.status(500).json({ error: "Erro ao buscar banners" });
  }
});

// Listar todos os banners, inclusive os desativados (admin)
app.get(
  "/api/admin/banners",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    try {
      const banners = await db("banners")
        .select(BANNER_COLUMNS)
        .orderBy("order", "asc")
        .orderBy("created_at", "asc");
      res.json(banners.map(serializeBanner));
    } catch (e) {
      console.error("❌ Erro ao buscar banners (admin):", e);
      res.status(500).json({ error: "Erro ao buscar banners" });
    }
  },
);

// Criar banner
app.post(
  "/api/banners",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    const { image, alt, buttonLabel, category, query, order, active } =
      req.body;
    if (!image || !String(image).trim()) {
      return res.status(400).json({ error: "A imagem do banner é obrigatória" });
    }
    try {
      // Sem ordem informada, o banner entra no fim do carrossel.
      let bannerOrder = Number(order);
      if (!Number.isFinite(bannerOrder)) {
        const last = await db("banners").max("order as maxOrder").first();
        bannerOrder = Number(last?.maxOrder ?? -1) + 1;
      }
      const newBanner = {
        id: `banner_${Date.now()}`,
        image: String(image).trim(),
        alt: (alt || "").trim(),
        buttonLabel: (buttonLabel || "").trim() || "Ver coleção",
        category: category ? String(category).trim() : null,
        query: query ? String(query).trim() : null,
        order: bannerOrder,
        active: active === undefined ? true : Boolean(active),
      };
      await db("banners").insert(newBanner);
      res.status(201).json(serializeBanner(newBanner));
    } catch (e) {
      console.error("❌ Erro ao criar banner:", e);
      res.status(500).json({ error: "Erro ao criar banner" });
    }
  },
);

// Atualizar banner
app.put(
  "/api/banners/:id",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    const { id } = req.params;
    const { image, alt, buttonLabel, category, query, order, active } =
      req.body;
    try {
      const exists = await db("banners").where({ id }).first();
      if (!exists) {
        return res.status(404).json({ error: "Banner não encontrado" });
      }
      const updates = {};
      if (image !== undefined) {
        if (!String(image).trim()) {
          return res
            .status(400)
            .json({ error: "A imagem do banner é obrigatória" });
        }
        updates.image = String(image).trim();
      }
      if (alt !== undefined) updates.alt = String(alt).trim();
      if (buttonLabel !== undefined) {
        updates.buttonLabel = String(buttonLabel).trim() || "Ver coleção";
      }
      // category/query aceitam string vazia como "limpar o vínculo"
      if (category !== undefined) {
        updates.category = String(category).trim() || null;
      }
      if (query !== undefined) {
        updates.query = String(query).trim() || null;
      }
      if (order !== undefined && Number.isFinite(Number(order))) {
        updates.order = Number(order);
      }
      if (active !== undefined) updates.active = Boolean(active);

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: "Nenhum campo para atualizar" });
      }
      await db("banners").where({ id }).update(updates);
      const updated = await db("banners")
        .select(BANNER_COLUMNS)
        .where({ id })
        .first();
      res.json(serializeBanner(updated));
    } catch (e) {
      console.error("❌ Erro ao atualizar banner:", e);
      res.status(500).json({ error: "Erro ao atualizar banner" });
    }
  },
);

// Deletar banner
app.delete(
  "/api/banners/:id",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    const { id } = req.params;
    try {
      const exists = await db("banners").where({ id }).first();
      if (!exists) {
        return res.status(404).json({ error: "Banner não encontrado" });
      }
      await db("banners").where({ id }).del();
      res.json({ success: true, message: "Banner deletado com sucesso" });
    } catch (e) {
      console.error("❌ Erro ao deletar banner:", e);
      res.status(500).json({ error: "Erro ao deletar banner" });
    }
  },
);

// Reordenar banners em lote (recebe a lista de ids na ordem desejada)
app.put(
  "/api/banners/reorder/all",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: "Lista de ids é obrigatória" });
    }
    try {
      await db.transaction(async (trx) => {
        for (let index = 0; index < ids.length; index += 1) {
          await trx("banners").where({ id: ids[index] }).update({ order: index });
        }
      });
      const banners = await db("banners")
        .select(BANNER_COLUMNS)
        .orderBy("order", "asc")
        .orderBy("created_at", "asc");
      res.json(banners.map(serializeBanner));
    } catch (e) {
      console.error("❌ Erro ao reordenar banners:", e);
      res.status(500).json({ error: "Erro ao reordenar banners" });
    }
  },
);

// Verificar se CPF ou CNPJ existe (POST)
// Tela de login: identifica se o que foi digitado (CPF/CNPJ, e-mail ou
// usuário de funcionário) pertence a um cliente e/ou funcionário.
// Devolve só o tipo e o primeiro nome, nunca os dados da conta.
app.post("/api/auth/identify", async (req, res) => {
  try {
    const raw = String(req.body?.identifier || "").trim();
    if (!raw) return res.status(400).json({ error: "Informe CPF, CNPJ ou e-mail." });

    let customer = null;
    let staff = null;
    const digits = raw.replace(/\D/g, "");
    const looksLikeDocument = !/[a-zA-Z@]/.test(raw);

    if (looksLikeDocument) {
      if (digits.length !== 11 && digits.length !== 14) {
        return res
          .status(400)
          .json({ error: "Documento inválido. Digite 11 dígitos (CPF) ou 14 (CNPJ)." });
      }
      customer = await db("users").where({ cpf: digits }).first();
    } else if (isEmailLike(raw)) {
      const email = normalizeEmail(raw);
      customer = await db("users").whereRaw("lower(email) = ?", [email]).first();
      staff = await db("staff_users").whereRaw("lower(email) = ?", [email]).first();
    } else {
      staff = await db("staff_users").where({ username: normalizeUsername(raw) }).first();
    }

    const staffActive = staff ? toPublicStaff(staff).active : false;
    const kinds = [];
    if (staff && staffActive) kinds.push("staff");
    if (customer) kinds.push("customer");
    const firstName = (value) => String(value || "").trim().split(/\s+/)[0] || "";

    res.json({
      exists: kinds.length > 0,
      kinds,
      name: firstName((staff && staffActive && staff.name) || customer?.name),
      isDocument: looksLikeDocument,
      staffDisabled: Boolean(staff && !staffActive),
    });
  } catch (e) {
    console.error("❌ Erro ao identificar login:", e);
    res.status(500).json({ error: "Erro ao verificar login" });
  }
});

app.post("/api/users/check-cpf", async (req, res) => {
  try {
    const { cpf } = req.body;
    const docClean = String(cpf).replace(/\D/g, "");
    if (docClean.length !== 11 && docClean.length !== 14) {
      return res
        .status(400)
        .json({ error: "Documento inválido. Digite 11 ou 14 dígitos." });
    }
    const user = await db("users").where({ cpf: docClean }).first();
    if (user) {
      // Só o necessário para a tela de senha ("Olá, Fulano!")
      return res.json({ exists: true, user: { name: user.name } });
    } else {
      return res.json({ exists: false, requiresRegistration: true });
    }
  } catch (e) {
    console.error("❌ Erro ao verificar documento:", e);
    res.status(500).json({ error: "Erro ao verificar documento" });
  }
});

// Buscar usuário por CPF ou CNPJ
app.get("/api/users/cpf/:cpf", authenticateToken, authorizeAdmin, async (req, res) => {
  try {
    const docClean = String(req.params.cpf).replace(/\D/g, "");

    // Aceita tanto 11 (CPF) quanto 14 (CNPJ)
    if (docClean.length !== 11 && docClean.length !== 14) {
      return res
        .status(400)
        .json({ error: "Documento inválido. Digite 11 ou 14 dígitos." });
    }

    const user = await db("users").where({ cpf: docClean }).first();

    if (!user) {
      return res.status(404).json({ error: "Usuário não encontrado" });
    }

    res.json(sanitizeUser(user));
  } catch (e) {
    console.error("❌ Erro ao buscar usuário por documento:", e);
    res.status(500).json({ error: "Erro ao buscar usuário" });
  }
});

app.get("/api/users", authenticateToken, authorizeAdmin, async (req, res) => {
  try {
    const users = await db("users").select("*");

    // Mapeia os usuários garantindo que o histórico seja sempre um objeto/array válido
    const formattedUsers = users.map(sanitizeUser);

    res.json(formattedUsers);
  } catch (e) {
    console.error("❌ Erro ao listar usuários:", e);
    res.status(500).json({ error: "Erro ao buscar usuários" });
  }
});

// Endpoint para listar todos os produtos (admin)
app.get(
  "/api/products",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    try {
      const products = await db("products").select("*").orderBy("id");
      res.json(products);
    } catch (e) {
      console.error("Erro ao buscar todos os produtos:", e);
      res.status(500).json({ error: "Erro ao buscar produtos" });
    }
  },
);

// ========== PASSO 1: Verificar se CPF existe (NÃO cria usuário) ==========
// ========== VERIFICAR EXISTÊNCIA DE CPF/CNPJ ===========
app.post("/api/", async (req, res) => {
  const { cpf } = req.body;
  const docClean = String(cpf).replace(/\D/g, "");

  if (docClean.length !== 11 && docClean.length !== 14) {
    return res.status(400).json({ error: "Documento inválido" });
  }

  try {
    const user = await db("users").where({ cpf: docClean }).first();

    if (user) {
      return res.json({
        exists: true,
        user: { id: user.id, name: user.name, cpf: user.cpf },
      });
    } else {
      return res.json({ exists: false, requiresRegistration: true });
    }
  } catch (e) {
    res.status(500).json({ error: "Erro ao consultar banco de dados" });
  }
});

// ========== PASSO 2: Cadastrar novo usuário (APENAS se não existir) ==========
app.post("/api/users/register", async (req, res) => {
  const { cpf, name, email, cep, address, phone, password } = req.body;
  console.log(`📝 [REGISTER] Nome: ${name}, Documento: ${cpf}`);

  // Validação de campos obrigatórios
  if (!cpf || !name || !email || !cep || !address || !phone || !password) {
    return res.status(400).json({ error: "Todos os campos são obrigatórios" });
  }

  const docClean = String(cpf).replace(/\D/g, "");

  // AJUSTE: Aceita 11 (CPF) ou 14 (CNPJ)
  if (docClean.length !== 11 && docClean.length !== 14) {
    return res.status(400).json({
      error: "Documento inválido. Digite 11 dígitos para CPF ou 14 para CNPJ.",
    });
  }

  try {
    // Verifica se já existe
    const exists = await db("users").where({ cpf: docClean }).first();

    if (exists) {
      console.log(`⚠️ Tentativa de cadastro duplicado: ${docClean}`);
      return res.status(409).json({
        error: "Este documento já está cadastrado",
      });
    }

    const emailInUse = await db("users")
      .where({ email: String(email).trim() })
      .first();
    if (emailInUse) {
      return res.status(409).json({ error: "Este email já está cadastrado" });
    }

    // Cria novo usuário
    console.log(`📝 Cadastrando novo usuário: ${name} (${docClean})`);

    const newUser = {
      password: hashCustomerPassword(password),
      id: `user_${Date.now()}`,
      name: name.trim(),
      email: email.trim(),
      cpf: docClean, // Armazenamos o CNPJ aqui normalmente
      cep: cep.trim(),
      address: address.trim(),
      phone: phone.trim(),
      historico: JSON.stringify([]),
      pontos: 0,
      role: "customer",
    };

    await db("users").insert(newUser);

    console.log(`✅ Usuário cadastrado com sucesso: ${newUser.id}`);

    res.status(201).json({
      success: true,
      user: sanitizeUser({ ...newUser, historico: [] }),
    });
  } catch (e) {
    console.error("❌ Erro ao cadastrar usuário:", e);
    res.status(500).json({ error: "Erro ao cadastrar usuário" });
  }
});

app.post("/api/users", authenticateToken, authorizeAdmin, async (req, res) => {
  const { cpf, name, email, id } = req.body;

  if (!cpf)
    return res.status(400).json({ error: "Documento (CPF/CNPJ) obrigatório" });

  const docClean = String(cpf).replace(/\D/g, "");

  // Validação para aceitar 11 ou 14 dígitos
  if (docClean.length !== 11 && docClean.length !== 14) {
    return res.status(400).json({
      error: "Documento inválido. Use 11 dígitos para CPF ou 14 para CNPJ.",
    });
  }

  try {
    // Verifica se usuário já existe (usando o documento limpo)
    const exists = await db("users").where({ cpf: docClean }).first();

    if (exists) {
      console.log(
        `ℹ️ Documento ${docClean} já cadastrado - retornando usuário existente`,
      );
      return res.json({
        ...sanitizeUser(exists),
        message: "Usuário já existe - login realizado",
      });
    }

    // Cria novo usuário
    const newUser = {
      id: id || `user_${Date.now()}`,
      name: name || "Sem Nome",
      email: email || "",
      cpf: docClean,
      historico: JSON.stringify([]),
      pontos: 0,
      role: "customer", // Adicionado para manter consistência com outros cadastros
    };

    await db("users").insert(newUser);

    console.log(`✅ Novo usuário (Doc: ${docClean}) criado com sucesso.`);
    res.status(201).json({ ...newUser, historico: [] });
  } catch (e) {
    console.error("❌ Erro ao salvar usuário:", e);
    res.status(500).json({ error: "Erro ao salvar usuário" });
  }
});

// ========== DEBUG: Endpoint temporário para ver TODOS os pedidos ==========
app.get("/api/debug/orders", async (req, res) => {
  try {
    const allOrders = await db("orders")
      .select("id", "status", "paymentStatus", "timestamp")
      .orderBy("timestamp", "desc")
      .limit(20);

    console.log(`🔍 [DEBUG] Total de pedidos no banco: ${allOrders.length}`);

    const summary = {
      total: allOrders.length,
      porStatus: {},
      pedidos: allOrders,
    };

    allOrders.forEach((order) => {
      // Conta por status
      const statusKey = `${order.status}/${order.paymentStatus}`;
      summary.porStatus[statusKey] = (summary.porStatus[statusKey] || 0) + 1;
    });

    res.json(summary);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get(
  "/api/orders",
  authenticateToken,
  authorizeKitchen,
  async (req, res) => {
    console.log(`🍳 [GET /api/orders] Requisição recebida!`);
    console.log(`🍳 [GET /api/orders] user role: ${req.user?.role}`);

    try {
      // SINGLE-TENANT: Retorna todos os pedidos pagos e ativos
      const orders = await db("orders")
        .whereIn("status", ["active", "preparing"])
        .whereIn("paymentStatus", ["paid", "authorized"])
        .orderBy("timestamp", "asc");

      console.log(`🍳 Cozinha: ${orders.length} pedido(s) PAGOS na fila`);

      if (orders.length > 0) {
        console.log(`📋 IDs dos pedidos:`, orders.map((o) => o.id).join(", "));
      }

      res.json(
        orders.map((o) => ({
          ...o,
          items: parseJSON(o.items),
          total: parseFloat(o.total),
        })),
      );
    } catch (e) {
      res.status(500).json({ error: "Erro ao buscar pedidos" });
    }
  },
);

app.post("/api/orders", async (req, res) => {
  const {
    userId,
    userName,
    userDoc,
    items,
    total,
    paymentId,
    observation,
    paymentType,
    paymentMethod,
    installments,
    fee,
    cashReceived,
    paymentSplits,
  } = req.body;

  // Pagamento mesclado na loja: valida as formas contra o total do pedido
  let mixedPayment = null;
  if (Array.isArray(paymentSplits) && paymentSplits.length > 1) {
    try {
      mixedPayment = buildPaymentFields(paymentSplits, roundMoney(total) || 0);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message });
    }
  }

  // Dinheiro: valida o valor recebido e calcula o troco no servidor
  let cashReceivedValue = null;
  let cashChangeValue = null;
  if (paymentMethod === "cash" && cashReceived !== undefined && cashReceived !== null && cashReceived !== "") {
    const received = Number(cashReceived);
    const orderTotal = Number(total) || 0;
    if (!Number.isFinite(received) || received < orderTotal) {
      return res.status(400).json({
        error: "Valor recebido em dinheiro menor que o total do pedido",
      });
    }
    cashReceivedValue = Number(received.toFixed(2));
    cashChangeValue = Number((received - orderTotal).toFixed(2));
  }

  // Venda feita pelo admin (com token válido): pode passar do estoque (o
  // carrinho avisa). Como todo pedido, reserva e só desconta na entrega.
  const isAdminSale = Boolean(getAdminTokenPayload(req));
  const orderId = `order_${Date.now()}`;

  try {
    // Iniciamos uma transação para garantir integridade dos dados
    await db.transaction(async (trx) => {
      // 1. Garante que o usuário existe
      const userExists = await trx("users").where({ id: userId }).first();
      if (!userExists) {
        await trx("users").insert({
          id: userId,
          name: userName || "Convidado",
          email: null,
          cpf: userDoc ? String(userDoc).replace(/\D/g, "") : null, // Salva o CPF/CNPJ aqui!
          historico: "[]",
          pontos: 0,
        });
      }

      // 2. Checagem de estoque
      const requestedItems = new Map();
      for (const item of Array.isArray(items) ? items : []) {
        const quantity = Number(item.quantity) || 1;
        if (!item.id || quantity <= 0) continue;

        const current = requestedItems.get(item.id) || {
          id: item.id,
          name: item.name,
          quantity: 0,
          // Venda do admin pode passar do estoque. Fora isso, vale o PIN:
          // senha de admin já verificada no /api/stock-override/verify;
          // aqui só confirmamos a assinatura do token, não a senha de novo.
          forceOverride:
            isAdminSale ||
            (Boolean(item.forceOverride) &&
              isValidStockOverrideToken(item.overrideToken)),
        };
        current.quantity += quantity;
        requestedItems.set(item.id, current);
      }

      if (requestedItems.size === 0) {
        throw new Error("Pedido sem itens validos");
      }

      // Preço bruto de cada produto no momento da venda: fica gravado no
      // pedido para que mudar o preço depois não altere pedidos antigos.
      const priceRawById = new Map();

      for (const item of requestedItems.values()) {
        const product = await trx("products").where({ id: item.id }).first();
        if (!product) {
          throw new Error(`Produto ${item.id} nao encontrado no estoque!`);
        }
        priceRawById.set(String(item.id), Number(product.priceRaw) || 0);

        // Admin também reserva: o disponível (estoque - reservado) precisa
        // contar tudo que foi vendido e ainda não entregue, senão o aviso de
        // falta de estoque não dispara.
        if (product.stock !== null) {
          const currentStock = Number(product.stock) || 0;
          // Reserva não bloqueia novos pedidos: só o estoque físico conta.
          const availableStock = Math.max(0, currentStock);

          if (availableStock < item.quantity && !item.forceOverride) {
            throw new Error(
              `Estoque insuficiente para ${item.name}. Disponivel: ${availableStock}, Solicitado: ${item.quantity}`,
            );
          }

          if (item.forceOverride && availableStock < item.quantity) {
            // Liberado via PIN: reserva mesmo sem saldo, o estoque poderá
            // ficar negativo quando a venda for confirmada.
            await trx("products")
              .where({ id: item.id })
              .increment("stock_reserved", item.quantity);
            await logStockMovement({
              productId: item.id,
              productName: item.name,
              quantity: item.quantity,
              type: "override_reserve",
              orderId,
              stockBefore: currentStock,
              stockAfter: currentStock,
              conn: trx,
            });
            continue;
          }

          const reserved = await trx("products")
            .where({ id: item.id })
            .where("stock", ">=", item.quantity)
            .increment("stock_reserved", item.quantity);

          if (!reserved) {
            throw new Error(
              `Estoque insuficiente para ${item.name}. Disponivel: ${availableStock}, Solicitado: ${item.quantity}`,
            );
          }
        }
      }

      // 3. Grava o preço bruto da época em todos os itens (vem do banco,
      // não do cliente). precoBrutoFixo marca que o valor é um snapshot.
      const itemsWithPrecoBruto = Array.isArray(items)
        ? items.map((item) => {
            const key = String(item.productId || item.id);
            const snapshot = priceRawById.has(key)
              ? priceRawById.get(key)
              : Number(item.precoBruto) || 0;
            return { ...item, precoBruto: snapshot, precoBrutoFixo: true };
          })
        : [];

      const newOrder = {
        id: orderId,
        userId: userId,
        userName: userName || "Cliente",
        total: total,
        timestamp: new Date().toISOString(),
        status: "pending",
        paymentStatus: "pending",
        paymentId: paymentId || null,
        paymentType: paymentType || null,
        paymentMethod: paymentMethod || null,
        items: JSON.stringify(itemsWithPrecoBruto),
        observation: observation || null,
        installments: installments || null,
        fee: fee || null,
        cashReceived: cashReceivedValue,
        cashChange: cashChangeValue,
        ...(mixedPayment
          ? {
              paymentMethod: mixedPayment.paymentMethod,
              paymentSplits: mixedPayment.paymentSplits,
              installments: mixedPayment.installments,
              fee: mixedPayment.fee,
              cashReceived: mixedPayment.cashReceived,
              cashChange: mixedPayment.cashChange,
            }
          : {}),
        // Todo pedido só sai do estoque na entrega; pagar não desconta
        deductOnDelivery: true,
        created_at: new Date(),
      };

      // 4. Salva o pedido
      await trx("orders").insert(newOrder);

      // 5. Salva os itens do pedido na tabela order_products
      if (Array.isArray(items) && items.length > 0) {
        const orderProducts = items.map((item) => ({
          order_id: newOrder.id,
          product_id: item.id,
          quantity: item.quantity || 1,
          price: item.price !== undefined ? item.price : 0,
        }));
        await trx("order_products").insert(orderProducts);
      }

      console.log(`✅ Pedido ${newOrder.id} criado com sucesso!`);
      res.status(201).json({ ...newOrder, items: items || [] });
    });
  } catch (e) {
    console.error("❌ Erro ao salvar pedido:", e);
    const isStockError = /Estoque insuficiente/.test(e.message || "");
    res
      .status(isStockError ? 409 : 500)
      .json({ error: e.message || "Erro ao salvar ordem" });
  }
});

// Buscar pedidos do usuário pelo userId
app.get("/api/users/:userId/orders", async (req, res) => {
  try {
    const { userId } = req.params;
    if (!userId) return res.status(400).json({ error: "userId obrigatório" });
    const orders = await db("orders")
      .where({ userId })
      .orderBy("timestamp", "desc");
    res.json(orders);
  } catch (e) {
    console.error("❌ Erro ao buscar pedidos do usuário:", e);
    res.status(500).json({ error: "Erro ao buscar pedidos do usuário" });
  }
});

// Atualizar pedido (adicionar paymentId após pagamento aprovado)
// Endpoint para marcar pedido como pago (presencial)
app.put("/api/orders/:id/mark-paid", async (req, res) => {
  const { id } = req.params;
  try {
    // Transação com o pedido travado: clique duplo não desconta duas vezes
    const found = await db.transaction(async (trx) => {
      const order = await trx("orders").where({ id }).forUpdate().first();
      if (!order) return false;

      const items = parseJSON(order.items);
      const updates = { paymentStatus: "paid" };
      // Pedido que desconta na entrega: pagar não mexe no estoque.
      if (order.deductOnDelivery) {
        console.log(`ℹ️ [mark-paid] Estoque segue a entrega. Pulando dedução.`);
      } else {
        // Desconta só o que ainda não saiu (ex.: já descontado na entrega)
        const updatedItems = await deductOrderStock(
          order,
          items,
          (item) => item.quantity,
          trx,
        );
        updates.items = JSON.stringify(updatedItems);
      }

      await trx("orders").where({ id }).update(updates);
      return true;
    });
    if (!found) {
      return res.status(404).json({ error: "Pedido não encontrado" });
    }
    res.json({
      success: true,
      message: "Pedido marcado como pago e estoque atualizado",
    });
  } catch (e) {
    console.error("❌ Erro ao marcar pedido como pago:", e);
    res.status(500).json({ error: "Erro ao marcar pedido como pago" });
  }
});

// Marca a entrega ao cliente.
// - Sem body: entrega tudo o que falta.
// - Com body { items: [{ id, quantity }] }: entrega parcial (apenas admin),
//   onde quantity é quanto está sendo entregue agora de cada produto.
// O estoque é descontado apenas pelo que foi entregue e ainda não tinha saído.
app.put("/api/orders/:id/mark-delivered", async (req, res) => {
  const { id } = req.params;
  const partialItems = Array.isArray(req.body?.items) ? req.body.items : null;

  if (partialItems && !getAdminTokenPayload(req)) {
    return res.status(403).json({
      success: false,
      message: "Entrega parcial requer permissão de administrador.",
    });
  }

  try {
    const result = await db.transaction(async (trx) => {
      const order = await trx("orders").where({ id }).forUpdate().first();
      if (!order) {
        const notFound = new Error("Pedido não encontrado.");
        notFound.status = 404;
        throw notFound;
      }

      const items = parseJSON(order.items);
      const deliveringNow = new Map();
      if (partialItems) {
        for (const entry of partialItems) {
          const quantity = Number(entry?.quantity) || 0;
          if (!entry?.id || quantity <= 0) continue;
          deliveringNow.set(
            entry.id,
            (deliveringNow.get(entry.id) || 0) + Math.floor(quantity),
          );
        }
        if (deliveringNow.size === 0) {
          const invalid = new Error("Informe a quantidade a entregar.");
          invalid.status = 400;
          throw invalid;
        }
      }

      const deliveredItems = items.map((item) => {
        const quantity = Number(item.quantity) || 0;
        const alreadyDelivered =
          item.deliveredQuantity !== undefined && item.deliveredQuantity !== null
            ? Number(item.deliveredQuantity) || 0
            : order.entregueCliente == 1
              ? quantity
              : 0;
        const remaining = Math.max(0, quantity - alreadyDelivered);
        const now = partialItems
          ? deliveringNow.get(item.id || item.productId) || 0
          : remaining;

        if (now > remaining) {
          const invalid = new Error(
            `Quantidade de ${item.name} maior que a pendente (${remaining}).`,
          );
          invalid.status = 400;
          throw invalid;
        }
        return { ...item, deliveredQuantity: alreadyDelivered + now };
      });

      // Desconta o estoque do que foi entregue. Para pedido já pago (sem
      // deductOnDelivery) o estoque já saiu no pagamento e nada muda aqui.
      const updatedItems = await deductOrderStock(
        order,
        deliveredItems,
        (item) => item.deliveredQuantity,
        trx,
      );

      const fullyDelivered = updatedItems.every(
        (item) => item.deliveredQuantity >= (Number(item.quantity) || 0),
      );

      await trx("orders")
        .where({ id })
        .update({
          items: JSON.stringify(updatedItems),
          entregueCliente: fullyDelivered,
          // A partir da primeira entrega parcial o estoque segue a entrega
          ...(partialItems ? { deductOnDelivery: true } : {}),
        });

      return { items: updatedItems, fullyDelivered };
    });

    return res.json({
      success: true,
      message: result.fullyDelivered
        ? "Pedido marcado como entregue ao cliente."
        : "Entrega parcial registrada.",
      entregueCliente: result.fullyDelivered,
      items: result.items,
    });
  } catch (e) {
    if (e.status) {
      return res.status(e.status).json({ success: false, message: e.message });
    }
    console.error("❌ Erro ao marcar pedido como entregue:", e);
    res.status(500).json({ success: false, error: e.message });
  }
});

// Formas de pagamento aceitas em pagamento mesclado / edição pelo admin
const EDITABLE_PAYMENT_METHODS = [
  "credit",
  "debit",
  "pix",
  "cash",
  "cheque",
  "boleto",
];

const roundMoney = (value) => Math.round(Number(value) * 100) / 100;

const paymentError = (message) => {
  const error = new Error(message);
  error.status = 400;
  return error;
};

// Valida as formas de pagamento (uma ou mais) contra o total do pedido e
// devolve os campos a gravar no pedido. Cada forma:
// { method, amount, installments?, cashReceived?, fee?, baseAmount? }
// - amount: quanto é cobrado nessa forma (já com a taxa da maquininha)
// - fee / baseAmount: taxa (%) e valor sem taxa, nas partes no cartão
// Lança erro com status 400 quando algo não fecha.
const buildPaymentFields = (rawSplits, orderTotal) => {
  const splits = [];
  for (const raw of rawSplits) {
    const method = String(raw?.method || "").toLowerCase();
    if (!EDITABLE_PAYMENT_METHODS.includes(method)) {
      throw paymentError(`Forma de pagamento inválida: ${raw?.method}`);
    }
    const amount = roundMoney(raw?.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw paymentError("Informe um valor maior que zero em cada forma");
    }

    const split = { method, amount };
    if (method === "credit") {
      split.installments = Math.max(1, parseInt(raw?.installments) || 1);
    }
    const fee = Number(raw?.fee);
    if ((method === "credit" || method === "debit") && fee > 0) {
      split.fee = fee;
      const baseAmount = roundMoney(raw?.baseAmount);
      if (Number.isFinite(baseAmount) && baseAmount > 0) {
        split.baseAmount = baseAmount;
      }
    }
    if (
      method === "cash" &&
      raw?.cashReceived !== undefined &&
      raw?.cashReceived !== null &&
      raw?.cashReceived !== ""
    ) {
      const received = roundMoney(raw.cashReceived);
      if (!Number.isFinite(received) || received < amount) {
        throw paymentError(
          "Valor recebido em dinheiro menor que o valor em dinheiro",
        );
      }
      split.cashReceived = received;
      split.cashChange = roundMoney(received - amount);
    }
    splits.push(split);
  }

  const splitsTotal = roundMoney(
    splits.reduce((sum, split) => sum + split.amount, 0),
  );
  if (Math.abs(splitsTotal - orderTotal) > 0.009) {
    throw paymentError(
      `A soma das formas de pagamento (R$ ${splitsTotal.toFixed(2)}) precisa ser igual ao total do pedido (R$ ${orderTotal.toFixed(2)})`,
    );
  }

  const isMixed = splits.length > 1;
  const creditSplit = splits.find((split) => split.method === "credit");
  const cashSplit = splits.find((split) => split.method === "cash");

  return {
    paymentMethod: isMixed ? "mixed" : splits[0].method,
    paymentSplits: isMixed ? JSON.stringify(splits) : null,
    installments: creditSplit ? creditSplit.installments : 1,
    // Taxa (%) do crédito; sem crédito não há taxa de parcelamento
    fee: creditSplit ? (creditSplit.fee ?? null) : 0,
    cashReceived: cashSplit?.cashReceived ?? null,
    cashChange: cashSplit?.cashChange ?? null,
  };
};

// Edita um pedido já finalizado (apenas admin): troca o cliente e/ou a forma
// de pagamento. Body:
// - userId: novo cliente do pedido
// - paymentMethod (+ installments / cashReceived): uma única forma
// - paymentSplits: [{ method, amount, installments?, cashReceived? }] para
//   mesclar formas; a soma dos valores precisa fechar com o total do pedido.
// Total, itens, estoque e status de pagamento não são alterados.
app.put(
  "/api/admin/orders/:id",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    const { id } = req.params;
    const { userId, paymentMethod, installments, cashReceived, paymentSplits } =
      req.body || {};

    try {
      const order = await db("orders").where({ id }).first();
      if (!order) {
        return res.status(404).json({ error: "Pedido não encontrado" });
      }

      const updates = {};

      if (userId !== undefined && userId !== order.userId) {
        const user = await db("users").where({ id: userId }).first();
        if (!user) {
          return res.status(400).json({ error: "Cliente não encontrado" });
        }
        updates.userId = user.id;
        updates.userName = user.name || "Cliente";
      }

      const orderTotal = roundMoney(order.total) || 0;
      const hasSplits = Array.isArray(paymentSplits) && paymentSplits.length > 0;

      if (hasSplits || paymentMethod !== undefined) {
        const rawSplits = hasSplits
          ? paymentSplits
          : [
              {
                method: paymentMethod,
                amount: orderTotal,
                installments,
                cashReceived,
              },
            ];

        let fields;
        try {
          fields = buildPaymentFields(rawSplits, orderTotal);
        } catch (err) {
          if (err.status) {
            return res.status(err.status).json({ error: err.message });
          }
          throw err;
        }

        updates.paymentType = "presencial";
        updates.paymentMethod = fields.paymentMethod;
        updates.paymentSplits = fields.paymentSplits;
        updates.installments = fields.installments;
        // Mantém a taxa já gravada quando o crédito continua sem taxa informada
        if (fields.fee !== null) updates.fee = fields.fee;
        updates.cashReceived = fields.cashReceived;
        updates.cashChange = fields.cashChange;
      }

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: "Nada para alterar" });
      }

      await db("orders").where({ id }).update(updates);
      const updated = await db("orders").where({ id }).first();
      console.log(`✏️ Pedido ${id} editado pelo admin:`, Object.keys(updates));

      res.json({
        ...updated,
        items: parseJSON(updated.items),
        paymentSplits: parseJSON(updated.paymentSplits),
        total: parseFloat(updated.total),
      });
    } catch (e) {
      console.error("❌ Erro ao editar pedido:", e);
      res.status(500).json({ error: "Erro ao editar pedido" });
    }
  },
);

app.put("/api/orders/:id", async (req, res) => {
  const { id } = req.params;
  let { paymentId, paymentStatus } = req.body;
  // Importa serviço de pagamento para validação
  const { checkPaymentStatus } = await import("./services/paymentService.js");

  try {
    console.log(`📝 Atualizando pedido ${id} com payment ${paymentId}...`);

    // SINGLE-TENANT: Busca pedido apenas pelo id
    const order = await db("orders").where({ id }).first();

    if (!order) {
      return res.status(404).json({ error: "Pedido não encontrado" });
    }

    // Validação: paymentId deve ser string ou null
    if (paymentId !== undefined && paymentId !== null) {
      if (typeof paymentId !== "string") {
        paymentId = String(paymentId);
      }
      // Se vier objeto/array, zera
      if (
        typeof paymentId !== "string" ||
        paymentId === "[object Object]" ||
        Array.isArray(paymentId)
      ) {
        paymentId = null;
      }
    }

    const updates = {};
    if (paymentId !== undefined) updates.paymentId = paymentId;
    if (paymentStatus) updates.paymentStatus = paymentStatus;

    // 🎯 Validação real do pagamento antes de liberar pedido
    let isPaymentApproved = false;
    if (
      paymentId &&
      paymentStatus === "paid" &&
      order.status === "pending_payment"
    ) {
      try {
        // Consulta status real do pagamento
        const paymentResult = await checkPaymentStatus(paymentId, {
          mp_access_token: process.env.MP_ACCESS_TOKEN,
        });
        if (
          paymentResult &&
          (paymentResult.status === "approved" ||
            paymentResult.status === "authorized")
        ) {
          isPaymentApproved = true;
        }
      } catch (err) {
        console.error(
          "❌ Erro ao validar pagamento com Mercado Pago:",
          err.message,
        );
      }
      if (isPaymentApproved) {
        updates.status = "active";
        console.log(
          `🍳 Pedido ${id} liberado para COZINHA! (Pagamento REAL aprovado)`,
        );
      } else {
        console.warn(
          `⚠️ Pagamento não aprovado pelo Mercado Pago. Pedido NÃO liberado.`,
        );
        updates.status = "pending_payment";
      }
    }

    // Se pagamento foi aprovado, CONFIRMA a dedução do estoque
    if (
      isPaymentApproved &&
      order.paymentStatus === "pending" &&
      !order.deductOnDelivery
    ) {
      console.log(`✅ Pagamento aprovado! Confirmando dedução do estoque...`);

      const updatedItems = await deductOrderStock(
        order,
        parseJSON(order.items),
        (item) => item.quantity,
      );
      updates.items = JSON.stringify(updatedItems);

      console.log(`🎉 Estoque confirmado e deduzido!`);
    }

    await db("orders").where({ id }).update(updates);

    const updated = await db("orders").where({ id }).first();
    console.log(`✅ Pedido ${id} atualizado!`);

    res.json({
      ...updated,
      items: parseJSON(updated.items),
      total: parseFloat(updated.total),
    });
  } catch (e) {
    console.error("❌ Erro ao atualizar pedido:", e);
    res.status(500).json({ error: "Erro ao atualizar pedido" });
  }
});

app.delete(
  "/api/orders/:id",
  authenticateToken,
  authorizeKitchen,
  async (req, res) => {
    try {
      console.log(`🗑️ DELETE pedido ${req.params.id}`);

      // Verifica se o pedido existe
      const order = await db("orders").where({ id: req.params.id }).first();
      console.log(`📦 Pedido existe?`, order ? `SIM` : "NÃO");

      if (!order) {
        console.log(`❌ Pedido não encontrado`);
        return res.status(404).json({ error: "Pedido não encontrado" });
      }

      console.log(`✅ Pedido encontrado:`, {
        id: order.id,
        status: order.status,
      });

      // Libera a reserva do que ainda não saiu do estoque. Pedido pago com
      // desconto na entrega também segura reserva até ser entregue.
      {
        console.log(
          `🔓 Liberando reserva de estoque do pedido ${req.params.id}...`,
        );

        const items = parseJSON(order.items);

        for (const item of items) {
          const product = await db("products").where({ id: item.id }).first();
          const quantity = Number(item.quantity) || 0;
          const stillReserved = Math.max(
            0,
            quantity - Math.min(quantity, getItemStockDeducted(order, item)),
          );

          if (
            stillReserved > 0 &&
            isItemReserved(item) &&
            product &&
            product.stock !== null &&
            product.stock_reserved > 0
          ) {
            const newReserved = Math.max(
              0,
              product.stock_reserved - stillReserved,
            );

            await db("products")
              .where({ id: item.id })
              .update({ stock_reserved: newReserved });

            console.log(
              `  ↩️ ${item.name}: reserva ${product.stock_reserved} → ${newReserved}`,
            );
          }
        }

        console.log(`✅ Reserva liberada!`);
      }

      // Deleta o pedido do banco
      await db("orders").where({ id: req.params.id }).del();

      res.json({ ok: true });
    } catch (e) {
      console.error("❌ Erro ao finalizar pedido:", e);
      res.status(500).json({ error: "Erro ao finalizar" });
    }
  },
);

app.get("/api/user-orders", async (req, res) => {
  try {
    const { userId } = req.query;
    console.log(`📋 [GET /api/user-orders] userId: ${userId}`);

    let query = db("orders")
      .whereIn("paymentStatus", ["paid", "authorized"])
      .orderBy("timestamp", "desc");
    if (userId) {
      query = query.where({ userId });
    }
    const allOrders = await query.select("*");
    console.log(
      `📋 [GET /api/user-orders] ${allOrders.length} pedidos encontrados`,
    );

    res.json(
      allOrders.map((o) => ({
        ...o,
        items: parseJSON(o.items),
        total: parseFloat(o.total),
      })),
    );
  } catch (err) {
    console.error("❌ Erro em /api/user-orders:", err);
    res.status(500).json({ error: "Erro histórico" });
  }
});

// Excluir pedido do histórico (hard delete) + estornar estoque - apenas admin
app.delete(
  "/api/admin/orders/history/:id",
  authenticateToken,
  authorizeAdmin,
  async (req, res) => {
    try {
      const { id } = req.params;
      const restockedItems = [];

      await db.transaction(async (trx) => {
        const order = await trx("orders").where({ id }).first();
        if (!order) {
          const notFoundError = new Error("ORDER_NOT_FOUND");
          notFoundError.code = "ORDER_NOT_FOUND";
          throw notFoundError;
        }

        const items = parseJSON(order.items);

        for (const item of Array.isArray(items) ? items : []) {
          const productId = item?.id || item?.productId;
          const quantity = Number(item?.quantity) || 0;

          if (!productId || quantity <= 0) {
            continue;
          }

          const product = await trx("products")
            .where({ id: productId })
            .first();
          if (!product || product.stock === null) {
            continue;
          }

          const currentStock = Number(product.stock) || 0;
          const currentReserved = Number(product.stock_reserved) || 0;
          // Devolve ao estoque o que já saiu; o restante ainda estava reservado
          const deducted = Math.min(
            quantity,
            getItemStockDeducted(order, item),
          );

          const nextStock = currentStock + deducted;
          const nextReserved = isItemReserved(item)
            ? Math.max(0, currentReserved - (quantity - deducted))
            : currentReserved;

          await trx("products").where({ id: productId }).update({
            stock: nextStock,
            stock_reserved: nextReserved,
          });

          if (nextStock !== currentStock) {
            await trx("stock_movements").insert({
              productId,
              productName: item?.name || "Produto",
              quantity: deducted,
              type: "return",
              orderId: id,
              stock_before: currentStock,
              stock_after: nextStock,
              created_at: new Date(),
            });
          }

          restockedItems.push({
            productId,
            name: item?.name || "Produto",
            quantity,
            stockBefore: currentStock,
            stockAfter: nextStock,
            reservedBefore: currentReserved,
            reservedAfter: nextReserved,
          });
        }

        await trx("order_products").where({ order_id: id }).del();
        await trx("orders").where({ id }).del();
      });

      return res.json({
        ok: true,
        message: "Pedido excluído do banco e estoque estornado com sucesso",
        orderId: id,
        restockedItems,
      });
    } catch (e) {
      if (e.code === "ORDER_NOT_FOUND") {
        return res.status(404).json({ error: "Pedido não encontrado" });
      }

      console.error("❌ [DELETE /api/admin/orders/history/:id] Erro:", e);
      return res.status(500).json({
        error: "Erro ao excluir pedido do histórico",
        message: e.message,
      });
    }
  },
);

// Endpoint para histórico de pedidos com filtros de data
app.get("/api/orders/history", async (req, res) => {
  try {
    console.log(
      "📋 [GET /api/orders/history] Buscando histórico de pedidos...",
    );
    const { start, end } = req.query;
    let query = db("orders")
      .where(function () {
        this.whereIn("paymentStatus", ["paid", "authorized"]).orWhere(
          function () {
            this.where("paymentType", "presencial");
          },
        );
      })
      .andWhere(function () {
        this.where("hiddenFromHistory", false).orWhereNull("hiddenFromHistory");
      })
      .orderBy("timestamp", "desc");
    if (start) query = query.where("timestamp", ">=", start);
    if (end) query = query.where("timestamp", "<=", end);
    const orders = await query;
    console.log(
      `📋 [GET /api/orders/history] Encontrados ${orders.length} pedidos`,
    );
    const parsedOrders = orders.map((o) => ({
      ...o,
      items: typeof o.items === "string" ? JSON.parse(o.items) : o.items,
      paymentSplits: parseJSON(o.paymentSplits),
      total: parseFloat(o.total),
      paymentMethod:
        o.paymentMethod ||
        o.payment_method ||
        o.payment_method_id ||
        o.paymentType ||
        "-",
    }));
    res.json(parsedOrders);
  } catch (e) {
    console.error("❌ [GET /api/orders/history] Erro:", e);
    res.status(500).json({
      error: "Erro ao buscar histórico de pedidos",
      message: e.message,
    });
  }
});

// Verificar se pedido existe (útil para debug)
app.get("/api/orders/:id", async (req, res) => {
  try {
    const order = await db("orders").where({ id: req.params.id }).first();
    if (!order) {
      return res.status(404).json({ error: "Pedido não encontrado" });
    }
    res.json({
      ...order,
      items: parseJSON(order.items),
      total: parseFloat(order.total),
    });
  } catch (e) {
    res.status(500).json({ error: "Erro ao buscar pedido" });
  }
});

// --- IPN MERCADO PAGO (Para pagamentos físicos Point) ---

app.post("/api/notifications/mercadopago", async (req, res) => {
  const timestamp = new Date().toISOString();
  console.log(`\n${"=".repeat(60)}`);
  console.log(`🔔 [${timestamp}] IPN RECEBIDO DO MERCADO PAGO (Point)`);
  console.log(`${"=".repeat(60)}`);
  console.log("Headers:", JSON.stringify(req.headers, null, 2));
  console.log("Query Params:", JSON.stringify(req.query, null, 2));
  console.log("Body:", JSON.stringify(req.body, null, 2));
  console.log(`${"=".repeat(60)}\n`);

  try {
    // IPN pode vir via query params (?id=X&topic=Y) ou body webhook
    let id = req.query.id || req.body?.data?.id || req.body?.resource;
    let topic = req.query.topic || req.body?.type;

    console.log(`🔍 IPN extraído: ID=${id}, Topic=${topic}`);

    // Responde rápido ao MP (obrigatório - SEMPRE 200 OK)
    res.status(200).send("OK");

    // Processa notificação em background
    if (topic === "point_integration_ipn" && id) {
      console.log(`📨 Processando IPN do Point: ${id}`);

      // Single-tenant: utilize credenciais globais
      let intent = null;
      // Single-tenant: utilize apenas credenciais globais
      // Exemplo: buscar intent usando process.env.MP_ACCESS_TOKEN
      // ...existing code...

      // Se foi cancelado, já processa aqui
      if (intent.state === "CANCELED") {
        console.log(`❌ Payment Intent CANCELADO via IPN`);

        // Limpa a fila
        try {
          await paymentService.clearPaymentQueue({
            mp_access_token: MP_ACCESS_TOKEN,
            mp_device_id: MP_DEVICE_ID,
          });
          console.log(`🧹 Fila limpa após cancelamento via IPN`);
        } catch (e) {
          console.warn(`⚠️ Erro ao limpar fila: ${e.message}`);
        }

        // Cancela o pedido no banco
        if (orderId) {
          try {
            const order = await db("orders").where({ id: orderId }).first();
            if (order && order.paymentStatus === "pending") {
              // Libera estoque
              const items = parseJSON(order.items);
              for (const item of items) {
                const product = await db("products")
                  .where({ id: item.id })
                  .first();
                if (
                  product &&
                  product.stock !== null &&
                  product.stock_reserved > 0
                ) {
                  const newReserved = Math.max(
                    0,
                    product.stock_reserved - item.quantity,
                  );
                  await db("products")
                    .where({ id: item.id })
                    .update({ stock_reserved: newReserved });
                  console.log(
                    `  ↩️ Estoque liberado: ${item.name} (${product.stock_reserved} → ${newReserved})`,
                  );
                }
              }

              // Atualiza pedido
              await db("orders").where({ id: orderId }).update({
                paymentStatus: "canceled",
                status: "canceled",
              });
              console.log(`✅ Pedido ${orderId} cancelado via IPN`);
            }
          } catch (dbError) {
            console.error(
              `❌ Erro ao cancelar pedido ${orderId}:`,
              dbError.message,
            );
          }
        }
        return;
      }

      // Se tem payment.id, busca o pagamento real
      if (intent.payment && intent.payment.id) {
        const paymentId = intent.payment.id;
        console.log(`💳 Buscando detalhes do pagamento real: ${paymentId}`);

        const paymentUrl = `https://api.mercadopago.com/v1/payments/${paymentId}`;
        const paymentResp = await fetch(paymentUrl, {
          headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` },
        });

        if (paymentResp.ok) {
          const payment = await paymentResp.json();
          console.log(`💳 Pagamento ${paymentId} | Status: ${payment.status}`);

          if (
            payment.status === "approved" ||
            payment.status === "authorized"
          ) {
            // Atualiza pedido no banco
            if (orderId) {
              try {
                const order = await db("orders").where({ id: orderId }).first();
                if (order && order.paymentStatus === "pending") {
                  // Sem isso a reserva nunca era liberada nem o estoque baixado
                  const stockUpdates = order.deductOnDelivery
                    ? {}
                    : {
                        items: JSON.stringify(
                          await deductOrderStock(
                            order,
                            parseJSON(order.items),
                            (item) => item.quantity,
                          ),
                        ),
                      };
                  await db("orders")
                    .where({ id: orderId })
                    .update({
                      paymentStatus: "paid",
                      status: "preparing",
                      paymentType: "online",
                      paymentMethod: payment.payment_method_id || "unknown",
                      ...stockUpdates,
                    });
                  console.log(
                    `✅ Pedido ${orderId} marcado como PAGO via IPN Card`,
                  );
                }
              } catch (dbError) {
                console.error(
                  `❌ Erro ao atualizar pedido ${orderId}:`,
                  dbError.message,
                );
              }
            }

            // Limpa a fila
            try {
              await paymentService.clearPaymentQueue({
                mp_access_token: MP_ACCESS_TOKEN,
                mp_device_id: MP_DEVICE_ID,
              });
              console.log(`🧹 Fila limpa após aprovação via IPN`);
            } catch (e) {
              console.warn(`⚠️ Erro ao limpar fila: ${e.message}`);
            }

            const amountInCents = Math.round(payment.transaction_amount * 100);
            const cacheKey = `amount_${amountInCents}`;

            await cachePayment(cacheKey, {
              paymentId: payment.id,
              amount: payment.transaction_amount,
              status: payment.status,
              timestamp: Date.now(),
            });

            console.log(
              `✅ Pagamento ${paymentId} confirmado via IPN! Valor: R$ ${payment.transaction_amount}`,
            );
            console.log(
              `ℹ️ External reference: ${
                payment.external_reference || "não informado"
              }`,
            );
          } else if (
            payment.status === "rejected" ||
            payment.status === "cancelled" ||
            payment.status === "refunded"
          ) {
            // Cancela o pedido no banco
            if (orderId) {
              try {
                const order = await db("orders").where({ id: orderId }).first();
                if (order && order.paymentStatus === "pending") {
                  // Libera estoque
                  const items = parseJSON(order.items);
                  for (const item of items) {
                    const product = await db("products")
                      .where({ id: item.id })
                      .first();
                    if (
                      product &&
                      product.stock !== null &&
                      product.stock_reserved > 0
                    ) {
                      const newReserved = Math.max(
                        0,
                        product.stock_reserved - item.quantity,
                      );
                      await db("products")
                        .where({ id: item.id })
                        .update({ stock_reserved: newReserved });
                      console.log(
                        `↩️ Estoque liberado: ${item.name} (${product.stock_reserved} → ${newReserved})`,
                      );
                    }
                  }

                  // Atualiza pedido
                  await db("orders").where({ id: orderId }).update({
                    paymentStatus: "canceled",
                    status: "canceled",
                  });
                  console.log(`✅ Pedido ${orderId} cancelado via IPN Card`);
                }
              } catch (dbError) {
                console.error(
                  `❌ Erro ao cancelar pedido ${orderId}:`,
                  dbError.message,
                );
              }
            }

            // Limpa a fila
            try {
              await paymentService.clearPaymentQueue({
                mp_access_token: MP_ACCESS_TOKEN,
                mp_device_id: MP_DEVICE_ID,
              });
              console.log(`🧹 Fila limpa após rejeição via IPN`);
            } catch (e) {
              console.warn(`⚠️ Erro ao limpar fila: ${e.message}`);
            }

            console.log(
              `❌ Pagamento ${paymentId} REJEITADO via IPN! Status: ${payment.status}`,
            );
            console.log(
              `ℹ️ External reference: ${
                payment.external_reference || "não informado"
              }`,
            );

            // Remove do cache se existir
            const amountInCents = Math.round(payment.transaction_amount * 100);
            const cacheKey = `amount_${amountInCents}`;
            await deleteCachedPayment(cacheKey);
            console.log(`🧹 Cache limpo para ${cacheKey}`);
          } else {
            console.log(
              `⏳ Pagamento ${paymentId} com status: ${payment.status} - aguardando`,
            );
          }
        }
      }
      return;
    }

    // Fallback: payment PIX
    if (topic === "payment" && id) {
      console.log(`📨 Processando IPN de pagamento PIX: ${id}`);

      // Single-tenant: utilize credenciais globais
      let payment = null;
      let storeUsed = null;
      // ...implemente aqui a lógica single-tenant se necessário...
      // Exemplo: buscar payment usando process.env.MP_ACCESS_TOKEN
      // ...existing code...

      if (payment.status === "approved") {
        console.log(`✅ Pagamento PIX ${id} APROVADO via IPN!`);

        // Atualiza pedido no banco
        const orderId = payment.external_reference;
        if (orderId) {
          try {
            const order = await db("orders").where({ id: orderId }).first();
            if (order && order.paymentStatus === "pending") {
              // Sem isso a reserva nunca era liberada nem o estoque baixado
              const stockUpdates = order.deductOnDelivery
                ? {}
                : {
                    items: JSON.stringify(
                      await deductOrderStock(
                        order,
                        parseJSON(order.items),
                        (item) => item.quantity,
                      ),
                    ),
                  };
              await db("orders").where({ id: orderId }).update({
                paymentStatus: "paid",
                status: "preparing",
                ...stockUpdates,
              });
              console.log(`✅ Pedido ${orderId} marcado como PAGO via IPN PIX`);
            }
          } catch (dbError) {
            console.error(
              `❌ Erro ao atualizar pedido ${orderId}:`,
              dbError.message,
            );
          }
        }
      } else if (
        payment.status === "cancelled" ||
        payment.status === "rejected"
      ) {
        console.log(
          `❌ Pagamento PIX ${id} ${payment.status.toUpperCase()} via IPN`,
        );

        // Cancela pedido e libera estoque
        const orderId = payment.external_reference;
        if (orderId) {
          try {
            const order = await db("orders").where({ id: orderId }).first();
            if (order && order.paymentStatus === "pending") {
              // Libera estoque
              const items = parseJSON(order.items);
              for (const item of items) {
                const product = await db("products")
                  .where({ id: item.id })
                  .first();
                if (
                  product &&
                  product.stock !== null &&
                  product.stock_reserved > 0
                ) {
                  const newReserved = Math.max(
                    0,
                    product.stock_reserved - item.quantity,
                  );
                  await db("products")
                    .where({ id: item.id })
                    .update({ stock_reserved: newReserved });
                  console.log(
                    `↩️ Estoque liberado: ${item.name} (${product.stock_reserved} → ${newReserved})`,
                  );
                }
              }

              await db("orders").where({ id: orderId }).update({
                paymentStatus: "canceled",
                status: "canceled",
              });
              console.log(`✅ Pedido ${orderId} cancelado via IPN PIX`);
            }
          } catch (dbError) {
            console.error(
              `❌ Erro ao cancelar pedido ${orderId}:`,
              dbError.message,
            );
          }
        }
      }
      return;
    }

    console.log(`⚠️ IPN ignorado - Topic: ${topic}, ID: ${id}`);
  } catch (error) {
    console.error("❌ Erro processando IPN:", error.message);
  }
});

// Endpoint teste para validar IPN
app.get("/api/notifications/mercadopago", (req, res) => {
  res.json({
    status: "ready",
    message: "IPN endpoint pronto",
  });
});

// --- WEBHOOK MERCADO PAGO (Notificação Instantânea) ---

app.post("/api/webhooks/mercadopago", async (req, res) => {
  const timestamp = new Date().toISOString();
  console.log(`\n${"=".repeat(60)}`);
  console.log(`🔔 [${timestamp}] WEBHOOK RECEBIDO DO MERCADO PAGO`);
  console.log(`${"=".repeat(60)}`);
  console.log("Headers:", JSON.stringify(req.headers, null, 2));
  console.log("Body:", JSON.stringify(req.body, null, 2));
  console.log(`${"=".repeat(60)}\n`);

  try {
    const { action, data, type } = req.body;

    // Responde rápido ao MP (obrigatório - SEMPRE 200 OK)
    res.status(200).json({ success: true, received: true });

    // Processa notificação em background
    if (action === "payment.created" || action === "payment.updated") {
      const paymentId = data?.id;

      if (!paymentId) {
        console.log("⚠️ Webhook sem payment ID");
        return;
      }

      console.log(`📨 Processando notificação de pagamento: ${paymentId}`);

      // Busca detalhes do pagamento
      const urlPayment = `https://api.mercadopago.com/v1/payments/${paymentId}`;
      const respPayment = await fetch(urlPayment, {
        headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` },
      });
      const payment = await respPayment.json();

      console.log(
        `💳 Pagamento ${paymentId} | Status: ${payment.status} | Valor: R$ ${payment.transaction_amount}`,
      );

      // Processa status do pagamento
      if (payment.status === "approved" || payment.status === "authorized") {
        const amountInCents = Math.round(payment.transaction_amount * 100);
        const cacheKey = `amount_${amountInCents}`;

        await cachePayment(cacheKey, {
          paymentId: payment.id,
          amount: payment.transaction_amount,
          status: payment.status,
          timestamp: Date.now(),
        });

        console.log(
          `✅ Pagamento ${paymentId} confirmado via Webhook! Valor: R$ ${payment.transaction_amount}`,
        );

        // DESCONTA DO ESTOQUE usando external_reference (ID do pedido)
        const externalRef = payment.external_reference;
        if (externalRef) {
          console.log(
            `📦 Processando desconto de estoque para pedido: ${externalRef}`,
          );

          try {
            // Busca o pedido no banco
            const order = await db("orders").where({ id: externalRef }).first();

            if (order) {
              // ✅ IDEMPOTÊNCIA: só desconta se o pedido ainda não foi pago
              if (
                order.paymentStatus === "paid" ||
                order.paymentStatus === "authorized"
              ) {
                console.log(
                  `⚠️ [Webhook] Pedido ${externalRef} já processado (${order.paymentStatus}). Ignorando dedução duplicada.`,
                );
              } else {
                const items = parseJSON(order.items);
                console.log(`  🛒 ${items.length} item(ns) no pedido`);

                // Desconta cada produto (pedido que desconta na entrega fica
                // só reservado até ser entregue)
                const updatedItems = order.deductOnDelivery
                  ? items
                  : await deductOrderStock(
                      order,
                      items,
                      (item) => item.quantity,
                    );

                // Atualiza o pedido para pago e ativo, salvando forma de pagamento
                await db("orders")
                  .where({ id: externalRef })
                  .update({
                    paymentStatus: "paid",
                    status: "active",
                    paymentType: "online",
                    paymentMethod: payment.payment_method_id || "unknown",
                    items: JSON.stringify(updatedItems),
                  });
                // Envia PDF por email para o cliente, se houver email
                if (order.email) {
                  try {
                    await sendOrderPdfEmail({ order, email: order.email });
                    console.log(`📧 PDF enviado para ${order.email}`);
                  } catch (e) {
                    console.error("Erro ao enviar PDF do pedido:", e);
                  }
                }

                console.log(
                  `🎉 Estoque atualizado com sucesso e pedido marcado como pago!`,
                );
              }
            } else {
              console.log(`⚠️ Pedido ${externalRef} não encontrado no banco`);
            }
          } catch (err) {
            console.error(`❌ Erro ao descontar estoque: ${err.message}`);
          }
        }
      } else if (
        payment.status === "rejected" ||
        payment.status === "cancelled" ||
        payment.status === "refunded"
      ) {
        console.log(
          `❌ Pagamento ${paymentId} REJEITADO/CANCELADO via Webhook! Status: ${payment.status}`,
        );
        console.log(
          `ℹ️ External reference: ${
            payment.external_reference || "não informado"
          }`,
        );

        // Remove do cache se existir
        const amountInCents = Math.round(payment.transaction_amount * 100);
        const cacheKey = `amount_${amountInCents}`;
        await deleteCachedPayment(cacheKey);
        console.log(`🧹 Cache limpo para ${cacheKey}`);
      } else {
        console.log(
          `⏳ Pagamento ${paymentId} com status: ${payment.status} - aguardando confirmação`,
        );
      }
    }
  } catch (error) {
    console.error("❌ Erro processando webhook:", error.message);
  }
});

// ============================================================================
// ⚠️ DEPRECATED: Endpoints de pagamento antigos (sem Multi-tenancy)
// ============================================================================
// ESTES ENDPOINTS FORAM REFATORADOS PARA:
// - services/paymentService.js (lógica de negócio)
// - controllers/paymentController.js (validação e controle)
// - routes/payment.js (rotas de pagamento)
//
// Agora usa apenas credenciais globais do Mercado Pago (mp_access_token, mp_device_id)
// Os endpoints estão em: /api/payment/*
//
// MANTER COMENTADO PARA REFERÊNCIA - REMOVER APÓS VALIDAÇÃO EM PRODUÇÃO
// ============================================================================

// --- INTEGRAÇÃO MERCADO PAGO POINT (Orders API Unificada) - COM MULTI-TENANCY ---

// CRIAR PAGAMENTO PIX (QR Code na tela)
app.post("/api/payment/create-pix", async (req, res) => {
  const { amount, description, orderId } = req.body;

  // Usa apenas credenciais globais (single-tenant)
  const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;
  const MP_DEVICE_ID = process.env.MP_DEVICE_ID;

  if (!MP_ACCESS_TOKEN) {
    console.error("Faltam credenciais do Mercado Pago");
    return res.json({ id: `mock_pix_${Date.now()}`, status: "pending" });
  }

  try {
    console.log(`💚 Criando pagamento PIX (QR Code) de R$ ${amount}...`);
    console.log(`📦 Payload: amount=${amount}, orderId=${orderId}`);

    const paymentPayload = {
      transaction_amount: parseFloat(amount),
      description: description || `Pedido ${orderId}`,
      payment_method_id: "pix",
      external_reference: orderId,
      notification_url:
        "https://backendkioskpro.onrender.com/api/notifications/mercadopago",
      payer: {
        email: "cliente@kiosk.com",
      },
    };

    console.log(
      `📤 Enviando para MP:`,
      JSON.stringify(paymentPayload, null, 2),
    );

    // Gera chave idempotente única para esta transação PIX
    const idempotencyKey = `pix_${orderId}_${Date.now()}`;

    const response = await fetch("https://api.mercadopago.com/v1/payments", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(paymentPayload),
    });

    const data = await response.json();

    console.log(
      `📥 Resposta MP (status ${response.status}):`,
      JSON.stringify(data, null, 2),
    );

    if (!response.ok) {
      console.error("❌ Erro ao criar pagamento PIX:", data);
      return res.status(response.status).json({
        error: data.message || "Erro ao criar PIX",
        details: data,
      });
    }

    console.log(`✅ PIX criado! Payment ID: ${data.id}`);
    console.log(
      `📱 QR Code: ${data.point_of_interaction?.transaction_data?.qr_code}`,
    );

    const pixResponse = {
      id: data.id,
      status: data.status || "pending",
      qr_code: data.point_of_interaction?.transaction_data?.qr_code,
      qr_code_base64:
        data.point_of_interaction?.transaction_data?.qr_code_base64,
      ticket_url: data.point_of_interaction?.transaction_data?.ticket_url,
      type: "pix",
    };

    console.log(
      `📤 Enviando resposta ao frontend:`,
      JSON.stringify(pixResponse, null, 2),
    );
    res.json(pixResponse);
  } catch (error) {
    console.error("Erro ao criar PIX:", error);
    res.status(500).json({ error: error.message });
  }
});

// Endpoint legado para compatibilidade - redireciona para create-card
app.post("/api/payment/create", async (req, res) => {
  console.log(
    "⚠️ Endpoint legado /api/payment/create chamado - redirecionando para /create-card",
  );
  // Encaminha a requisição para o handler correto
  req.url = "/api/payment/create-card";
  return app._router.handle(req, res);
});

// ==========================================
// --- ROTAS EXCLUSIVAS PIX (QR Code na Tela) ---
// ==========================================

app.post("/api/pix/create", async (req, res) => {
  const { amount, description, email, payerName, orderId } = req.body;

  if (!MP_ACCESS_TOKEN) return res.status(500).json({ error: "Sem token MP" });

  try {
    console.log(`💠 Gerando PIX QR Code de R$ ${amount}...`);

    const idempotencyKey = `pix_${orderId || Date.now()}_${Date.now()}`;

    const response = await fetch("https://api.mercadopago.com/v1/payments", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        transaction_amount: parseFloat(amount),
        description: description || "Pedido Kiosk",
        payment_method_id: "pix",
        payer: {
          email: email || "cliente@kiosk.com",
          first_name: payerName || "Cliente",
        },
        external_reference: orderId,
        notification_url:
          "https://backendkioskpro.onrender.com/api/notifications/mercadopago",
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error("❌ Erro ao gerar PIX:", data);
      throw new Error(data.message || "Erro ao gerar PIX");
    }

    const qrCodeBase64 =
      data.point_of_interaction?.transaction_data?.qr_code_base64;
    const qrCodeCopyPaste =
      data.point_of_interaction?.transaction_data?.qr_code;
    const paymentId = data.id;

    console.log(`✅ PIX gerado! Payment ID: ${paymentId}`);

    res.json({
      paymentId,
      qrCodeBase64,
      qrCodeCopyPaste,
      status: "pending",
      type: "pix",
    });
  } catch (error) {
    console.error("❌ Erro ao criar PIX:", error);
    res.status(500).json({ error: error.message || "Falha ao gerar PIX" });
  }
});

app.get("/api/pix/status/:id", async (req, res) => {
  const { id } = req.params;

  if (!MP_ACCESS_TOKEN) return res.status(500).json({ error: "Sem token" });

  try {
    console.log(`💠 Verificando status PIX: ${id}`);

    const response = await fetch(
      `https://api.mercadopago.com/v1/payments/${id}`,
      {
        headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` },
      },
    );

    const data = await response.json();

    console.log(`💠 Status PIX (${id}): ${data.status}`);

    if (data.status === "approved") {
      return res.json({ status: "approved", paymentId: id });
    }

    res.json({ status: data.status || "pending" });
  } catch (error) {
    console.error("❌ Erro ao verificar PIX:", error);
    res.json({ status: "pending" });
  }
});

// ==========================================

// CRIAR PAGAMENTO NA MAQUININHA (Point Integration API - volta ao original)
app.post("/api/payment/create-card", async (req, res) => {
  const { amount, description, orderId, paymentMethod } = req.body;
  // Usa apenas credenciais globais (single-tenant)
  const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;
  const MP_DEVICE_ID = process.env.MP_DEVICE_ID;

  // ✅ DETECÇÃO AUTOMÁTICA: Se for PIX, gera QR Code (Payments API) - NÃO DEVERIA CHEGAR AQUI
  if (paymentMethod === "pix") {
    console.log(
      `🔀 PIX detectado - redirecionando para /api/payment/create-pix`,
    );
    return res.status(400).json({
      error: "Use o endpoint /api/payment/create-pix para pagamentos PIX.",
    });
  }

  // ✅ CARTÕES: Segue para maquininha
  if (!MP_ACCESS_TOKEN || !MP_DEVICE_ID) {
    console.error("Faltam credenciais do Mercado Pago");
    return res.json({ id: `mock_pay_${Date.now()}`, status: "pending" });
  }

  try {
    console.log(`💳 Criando payment intent na Point ${MP_DEVICE_ID}...`);
    console.log(`💰 Método solicitado: ${paymentMethod || "todos"}`);

    // Payload simplificado para Point Integration API
    const payload = {
      amount: Math.round(parseFloat(amount) * 100), // Centavos
      description: description || `Pedido ${orderId}`,
      additional_info: {
        external_reference: orderId,
        print_on_terminal: true,
      },
    };

    // Se método especificado (crédito/débito), adiciona filtro
    if (paymentMethod) {
      const paymentTypeMap = {
        debit: "debit_card",
        credit: "credit_card",
      };

      const type = paymentTypeMap[paymentMethod];

      if (type) {
        payload.payment = {
          type: type,
          installments: paymentMethod === "credit" ? 1 : undefined,
          installments_cost: paymentMethod === "credit" ? "buyer" : undefined,
        };
        console.log(`🎯 Filtro ativo: ${type}`);
      }
    }

    console.log(
      `📤 Payload Point Integration:`,
      JSON.stringify(payload, null, 2),
    );

    const url = `https://api.mercadopago.com/point/integration-api/devices/${MP_DEVICE_ID}/payment-intents`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error(
        "❌ Erro ao criar payment intent:",
        JSON.stringify(data, null, 2),
      );
      console.error(`📡 Status HTTP: ${response.status}`);
      throw new Error(data.message || JSON.stringify(data.errors || data));
    }

    console.log(`✅ Payment intent criado! ID: ${data.id}`);
    console.log(`📱 Status: ${data.state}`);

    res.json({
      id: data.id,
      status: "open",
      type: "point",
    });
  } catch (error) {
    console.error("❌ Erro Pagamento Point:", error);
    console.error("❌ Stack trace:", error.stack);
    res
      .status(500)
      .json({ error: error.message || "Falha ao comunicar com maquininha" });
  }
});

// Verificar status PAGAMENTO (híbrido: Order PIX ou Payment Intent Point)
app.get("/api/payment/status/:paymentId", async (req, res) => {
  const { paymentId } = req.params;

  if (paymentId.startsWith("mock_")) return res.json({ status: "approved" });

  try {
    console.log(`🔍 [STATUS] Verificando pagamento: ${paymentId}`);

    // Usa apenas credenciais globais (single-tenant)
    const storeConfig = {
      mp_access_token: MP_ACCESS_TOKEN,
      mp_device_id: MP_DEVICE_ID,
    };

    if (!storeConfig.mp_access_token) {
      return res.status(500).json({ error: "Credenciais MP não configuradas" });
    }

    // 1. Tenta buscar como Payment Intent (Point Integration API)

    const intentUrl = `https://api.mercadopago.com/point/integration-api/payment-intents/${paymentId}`;
    const intentResponse = await fetch(intentUrl, {
      headers: { Authorization: `Bearer ${storeConfig.mp_access_token}` },
    });

    if (intentResponse.ok) {
      // É um Payment Intent (maquininha)
      const intent = await intentResponse.json();
      console.log(`💳 Payment Intent ${paymentId} | State: ${intent.state}`);

      // Verifica se tem payment.id (pagamento aprovado)
      if (intent.payment && intent.payment.id) {
        const realPaymentId = intent.payment.id;
        console.log(`✅ Payment Intent APROVADO! Payment ID: ${realPaymentId}`);

        // Busca detalhes do pagamento real para confirmar status
        try {
          const paymentDetailsUrl = `https://api.mercadopago.com/v1/payments/${realPaymentId}`;
          const paymentDetailsResp = await fetch(paymentDetailsUrl, {
            headers: { Authorization: `Bearer ${storeConfig.mp_access_token}` },
          });

          if (paymentDetailsResp.ok) {
            const paymentDetails = await paymentDetailsResp.json();
            console.log(`💳 Pagamento real status: ${paymentDetails.status}`);

            if (
              paymentDetails.status === "approved" ||
              paymentDetails.status === "authorized"
            ) {
              console.log(`✅ PAGAMENTO CONFIRMADO COMO APROVADO!`);

              // 🧹 Limpa a fila após aprovação
              try {
                console.log(`🧹 Limpando fila após aprovação...`);
                await paymentService.clearPaymentQueue({
                  mp_access_token: MP_ACCESS_TOKEN,
                  mp_device_id: MP_DEVICE_ID,
                });
              } catch (queueError) {
                console.warn(`⚠️ Erro ao limpar fila: ${queueError.message}`);
              }

              return res.json({
                status: "approved",
                paymentId: realPaymentId,
                paymentStatus: paymentDetails.status,
              });
            }

            // Verifica se foi rejeitado/cancelado
            if (
              paymentDetails.status === "rejected" ||
              paymentDetails.status === "cancelled" ||
              paymentDetails.status === "refunded"
            ) {
              console.log(
                `❌ PAGAMENTO REJEITADO/CANCELADO: ${paymentDetails.status}`,
              );

              // 🧹 Limpa a fila após rejeição
              try {
                console.log(`🧹 Limpando fila após rejeição...`);
                await paymentService.clearPaymentQueue({
                  mp_access_token: MP_ACCESS_TOKEN,
                  mp_device_id: MP_DEVICE_ID,
                });
              } catch (queueError) {
                console.warn(`⚠️ Erro ao limpar fila: ${queueError.message}`);
              }

              // Busca external_reference para liberar pedido
              const orderId = intent.additional_info?.external_reference;

              return res.json({
                status: "rejected",
                paymentId: realPaymentId,
                paymentStatus: paymentDetails.status,
                reason: "rejected_by_terminal",
                orderId: orderId || null,
              });
            }

            // Outros status (pending, in_process, etc)
            console.log(`⏳ PAGAMENTO PENDENTE: ${paymentDetails.status}`);
            return res.json({
              status: "pending",
              paymentId: realPaymentId,
              paymentStatus: paymentDetails.status,
            });
          }
        } catch (e) {
          console.log(`⚠️ Erro ao buscar detalhes do pagamento: ${e.message}`);
        }

        // Fallback: se não conseguiu buscar detalhes, retorna pending (não approved!)
        console.log(
          `⚠️ Fallback: não foi possível confirmar status do pagamento ${realPaymentId}`,
        );
        return res.json({ status: "pending", paymentId: realPaymentId });
      }

      // Estados finalizados - NÃO assume approved automaticamente!
      // FINISHED pode ser rejected, cancelled, refunded, etc
      if (intent.state === "FINISHED") {
        console.log(
          `⚠️ Intent FINISHED mas sem payment.id - precisa verificar manualmente`,
        );

        // Tenta buscar pelo external_reference se houver
        if (intent.additional_info?.external_reference) {
          const orderId = intent.additional_info.external_reference;
          console.log(
            `🔍 Tentando buscar pagamento por external_reference: ${orderId}`,
          );

          try {
            const searchUrl = `https://api.mercadopago.com/v1/payments/search?external_reference=${orderId}`;
            const searchResp = await fetch(searchUrl, {
              headers: {
                Authorization: `Bearer ${storeConfig.mp_access_token}`,
              },
            });

            if (searchResp.ok) {
              const searchData = await searchResp.json();
              if (searchData.results && searchData.results.length > 0) {
                const payment = searchData.results[0];
                console.log(
                  `💳 Pagamento encontrado via search: ${payment.id} | Status: ${payment.status}`,
                );

                if (
                  payment.status === "approved" ||
                  payment.status === "authorized"
                ) {
                  return res.json({
                    status: "approved",
                    paymentId: payment.id,
                  });
                } else if (
                  payment.status === "rejected" ||
                  payment.status === "cancelled" ||
                  payment.status === "refunded"
                ) {
                  return res.json({
                    status: "rejected",
                    paymentId: payment.id,
                  });
                } else {
                  return res.json({ status: "pending", paymentId: payment.id });
                }
              }
            }
          } catch (searchError) {
            console.log(
              `⚠️ Erro ao buscar por external_reference: ${searchError.message}`,
            );
          }
        }

        // Se não encontrou nada, retorna pending (não approved!)
        console.log(
          `⚠️ Intent FINISHED mas status do pagamento desconhecido - retornando pending`,
        );
        return res.json({ status: "pending", paymentId: paymentId });
      }

      if (intent.state === "CANCELED" || intent.state === "ERROR") {
        const isCanceled = intent.state === "CANCELED";
        const isError = intent.state === "ERROR";

        console.log(
          `❌ Intent ${intent.state}${
            isCanceled
              ? " (cancelado pelo usuário na maquininha)"
              : " (erro no processamento)"
          }`,
        );

        // 🧹 Limpa a fila após cancelamento/erro
        try {
          console.log(`🧹 Limpando fila após ${intent.state}...`);
          await paymentService.clearPaymentQueue({
            mp_access_token: MP_ACCESS_TOKEN,
            mp_device_id: MP_DEVICE_ID,
          });
        } catch (queueError) {
          console.warn(`⚠️ Erro ao limpar fila: ${queueError.message}`);
        }

        // --- LÓGICA DE CANCELAMENTO DO PEDIDO NO BANCO ---
        const orderId = intent.additional_info?.external_reference;
        if (orderId) {
          console.log(`  -> Pedido associado: ${orderId}. Cancelando...`);
          try {
            const order = await db("orders").where({ id: orderId }).first();

            // Apenas cancela se o pedido ainda estiver pendente
            if (order && order.paymentStatus === "pending") {
              // 1. Libera o estoque reservado
              const items = parseJSON(order.items);
              for (const item of items) {
                const product = await db("products")
                  .where({ id: item.id })
                  .first();
                if (
                  product &&
                  product.stock !== null &&
                  product.stock_reserved > 0
                ) {
                  const newReserved = Math.max(
                    0,
                    product.stock_reserved - item.quantity,
                  );
                  await db("products")
                    .where({ id: item.id })
                    .update({ stock_reserved: newReserved });
                  console.log(
                    `    ↩️ Estoque liberado para ${item.name}: ${product.stock_reserved} → ${newReserved}`,
                  );
                }
              }

              // 2. Atualiza o status do pedido para 'canceled'
              await db("orders")
                .where({ id: orderId })
                .update({ paymentStatus: "canceled", status: "canceled" });

              console.log(
                `  ✅ Pedido ${orderId} e estoque atualizados com sucesso!`,
              );
            } else {
              console.log(
                `  ⚠️ Pedido ${orderId} não está mais pendente ou não foi encontrado. Nenhuma ação necessária.`,
              );
            }
          } catch (dbError) {
            console.error(
              `  ❌ Erro ao cancelar o pedido ${orderId} no banco:`,
              dbError.message,
            );
          }
        }
        // --- FIM DA LÓGICA ---

        return res.json({
          status: "canceled",
          reason: isCanceled ? "canceled_by_user" : "payment_error",
          orderId: orderId || null,
          message: isCanceled
            ? "Pagamento cancelado na maquininha pelo usuário"
            : "Erro ao processar pagamento na maquininha",
        });
      }

      // Ainda pendente
      console.log(`⏳ Intent pendente (${intent.state})`);
      return res.json({ status: "pending" });
    }

    // 2. Se não é Payment Intent, tenta como Payment PIX
    console.log(`🔄 Não é Payment Intent, tentando como Payment PIX...`);

    const paymentUrl = `https://api.mercadopago.com/v1/payments/${paymentId}`;
    const paymentResponse = await fetch(paymentUrl, {
      headers: { Authorization: `Bearer ${storeConfig.mp_access_token}` },
    });

    if (paymentResponse.ok) {
      const payment = await paymentResponse.json();
      console.log(`💚 Payment ${paymentId} | Status: ${payment.status}`);

      if (payment.status === "approved") {
        console.log(`✅ Payment PIX APROVADO!`);
        return res.json({ status: "approved", paymentId: payment.id });
      } else if (
        payment.status === "cancelled" ||
        payment.status === "rejected"
      ) {
        console.log(`❌ Payment ${payment.status.toUpperCase()}`);
        return res.json({
          status: "canceled",
          reason: "canceled_by_system",
          paymentStatus: payment.status,
          message:
            payment.status === "cancelled"
              ? "Pagamento PIX cancelado"
              : "Pagamento PIX rejeitado",
        });
      }

      console.log(`⏳ Payment ainda pendente (${payment.status})`);
      return res.json({ status: "pending" });
    }

    // 3. Não encontrado em nenhum lugar
    console.log(`⚠️ Pagamento ${paymentId} não encontrado`);
    res.json({ status: "pending" });
  } catch (error) {
    console.error("❌ Erro ao verificar status:", error.message);
    res.json({ status: "pending" });
  }
});

// ENDPOINT LEGADO (para compatibilidade temporária com antigo sistema)
app.get("/api/payment/status-pix/:orderId", async (req, res) => {
  console.log(
    `⚠️ Endpoint legado /status-pix chamado - redirecionando para /status`,
  );
  return res.redirect(307, `/api/payment/status/${req.params.orderId}`);
});

// ==========================================
// --- CANCELAMENTO E LIMPEZA ---
// ==========================================

// Cancelar pagamento específico (Point Intent ou PIX Payment)
app.delete("/api/payment/cancel/:paymentId", async (req, res) => {
  const { paymentId } = req.params;
  // Usa apenas credenciais globais (single-tenant)
  const MP_ACCESS_TOKEN_LOCAL = MP_ACCESS_TOKEN;
  const MP_DEVICE_ID_LOCAL = MP_DEVICE_ID;

  if (!MP_ACCESS_TOKEN_LOCAL) {
    return res.json({ success: true, message: "Mock cancelado" });
  }

  try {
    console.log(`🛑 Tentando cancelar pagamento: ${paymentId}`);

    // 1. Tenta cancelar como um Payment Intent da maquininha (Point)
    if (MP_DEVICE_ID_LOCAL) {
      const urlIntent = `https://api.mercadopago.com/point/integration-api/devices/${MP_DEVICE_ID_LOCAL}/payment-intents/${paymentId}`;

      console.log(`  -> Enviando DELETE para a maquininha: ${urlIntent}`);
      const intentResponse = await fetch(urlIntent, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN_LOCAL}` },
      });

      // Se a requisição foi bem-sucedida (200, 204) ou se o recurso não foi encontrado (404, já foi cancelado), consideramos sucesso.
      if (intentResponse.ok || intentResponse.status === 404) {
        console.log(
          `✅ Comando de cancelamento para a maquininha enviado com sucesso para ${paymentId}.`,
        );
        return res.json({
          success: true,
          message: "Pagamento na maquininha cancelado.",
        });
      }
      // Se a API retornar 409, significa que o pagamento está sendo processado e não pode ser cancelado.
      if (intentResponse.status === 409) {
        console.log(
          `⚠️ Não foi possível cancelar ${paymentId} na maquininha: já está sendo processado.`,
        );
        return res.status(409).json({
          success: false,
          message: "Pagamento em processamento, não pode ser cancelado.",
        });
      }
    }

    // 2. Se não for um pagamento de maquininha ou se falhou, tenta cancelar como um pagamento PIX.
    console.log(`  -> Tentando cancelar como Payment PIX...`);
    const urlPayment = `https://api.mercadopago.com/v1/payments/${paymentId}`;
    const response = await fetch(urlPayment, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN_LOCAL}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ status: "cancelled" }),
    });

    if (response.ok) {
      console.log(`✅ Payment PIX ${paymentId} cancelado`);
      return res.json({ success: true, message: "PIX cancelado" });
    }

    // Se chegou aqui, não conseguiu cancelar
    console.log(`⚠️ Não foi possível cancelar ${paymentId} como PIX ou Point.`);
    return res.json({
      success: false,
      message: "Não foi possível cancelar - pode já estar finalizado",
    });
  } catch (error) {
    console.error("❌ Erro ao cancelar pagamento:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Limpar TODA a fila da maquininha (útil para logout/sair)
app.post("/api/payment/clear-all", async (req, res) => {
  // Usa apenas credenciais globais (single-tenant)
  const MP_ACCESS_TOKEN_LOCAL = MP_ACCESS_TOKEN;
  const MP_DEVICE_ID_LOCAL = MP_DEVICE_ID;

  if (!MP_ACCESS_TOKEN_LOCAL || !MP_DEVICE_ID_LOCAL) {
    return res.json({ success: true, cleared: 0 });
  }

  try {
    console.log(`🧹 [CLEAR ALL] Limpando TODA a fila da maquininha...`);

    const listUrl = `https://api.mercadopago.com/point/integration-api/devices/${MP_DEVICE_ID_LOCAL}/payment-intents`;
    const listResp = await fetch(listUrl, {
      headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN_LOCAL}` },
    });

    if (!listResp.ok) {
      return res.json({ success: false, error: "Erro ao listar intents" });
    }

    const listData = await listResp.json();
    const events = listData.events || [];

    console.log(`🔍 Encontradas ${events.length} intent(s) na fila`);

    let cleared = 0;

    for (const ev of events) {
      const iId = ev.payment_intent_id || ev.id;

      try {
        const delResp = await fetch(`${listUrl}/${iId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN_LOCAL}` },
        });

        if (delResp.ok || delResp.status === 404) {
          console.log(`  ✅ Intent ${iId} removida`);
          cleared++;
        }
      } catch (e) {
        console.log(`  ⚠️ Erro ao remover ${iId}: ${e.message}`);
      }

      // Pequeno delay entre remoções
      await new Promise((r) => setTimeout(r, 100));
    }

    console.log(
      `✅ [CLEAR ALL] ${cleared} intent(s) removida(s) - Maquininha limpa!`,
    );

    res.json({
      success: true,
      cleared: cleared,
      message: `${cleared} pagamento(s) removido(s) da fila`,
    });
  } catch (error) {
    console.error("❌ Erro ao limpar fila:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Configurar Point Smart 2 (modo operacional e vinculação)
// app.post("/api/point/configure", async (req, res) => {
//   // Usa apenas credenciais globais (single-tenant)
//   const MP_ACCESS_TOKEN_LOCAL = MP_ACCESS_TOKEN;
//   const MP_DEVICE_ID_LOCAL = MP_DEVICE_ID;

//   if (!MP_ACCESS_TOKEN_LOCAL || !MP_DEVICE_ID_LOCAL) {
//     return res.json({ success: false, error: "Credenciais não configuradas" });
//   }

//   try {
//     console.log(`⚙️ Configurando Point  2: ${MP_DEVICE_ID_LOCAL}`);

//     // Configuração do dispositivo Point Smart
//     const configUrl = `https://api.mercadopago.com/point/integration-api/devices/${MP_DEVICE_ID_LOCAL}`;

//     const configPayload = {
//       operating_mode: "PDV", // Modo PDV - integração com frente de caixa
//       // Isso mantém a Point vinculada e bloqueia acesso ao menu
//     };

//     const response = await fetch(configUrl, {
//       method: "PATCH",
//       headers: {
//         Authorization: `Bearer ${MP_ACCESS_TOKEN_LOCAL}`,
//         "Content-Type": "application/json",
//       },
//       body: JSON.stringify(configPayload),
//     });

//     if (response.ok) {
//       const data = await response.json();
//       console.log(`✅ Point Smart 2 configurada em modo PDV`);
//       console.log(`🔒 Menu bloqueado - apenas pagamentos via API`);

//       return res.json({
//         success: true,
//         message: "Point configurada com sucesso",
//         mode: "PDV",
//         device: data,
//       });
//     } else {
//       const error = await response.json();
//       console.error(`❌ Erro ao configurar Point:`, error);
//       return res.status(400).json({ success: false, error: error.message });
//     }
//   } catch (error) {
//     console.error("❌ Erro ao configurar Point Smart 2:", error.message);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// // Verificar status da Point Smart 2
// app.get("/api/point/status", async (req, res) => {
//   // Usa apenas credenciais globais (single-tenant)
//   const MP_ACCESS_TOKEN_LOCAL = MP_ACCESS_TOKEN;
//   const MP_DEVICE_ID_LOCAL = MP_DEVICE_ID;

//   if (!MP_ACCESS_TOKEN_LOCAL || !MP_DEVICE_ID_LOCAL) {
//     console.error("⚠️ Status Point: Credenciais não configuradas");
//     console.error(
//       `MP_ACCESS_TOKEN: ${MP_ACCESS_TOKEN_LOCAL ? "OK" : "AUSENTE"}`,
//     );
//     console.error(`MP_DEVICE_ID: ${MP_DEVICE_ID_LOCAL || "AUSENTE"}`);
//     return res.json({
//       connected: false,
//       error: "Credenciais não configuradas",
//     });
//   }

//   try {
//     console.log(`🔍 Verificando status da Point: ${MP_DEVICE_ID_LOCAL}`);

//     const deviceUrl = `https://api.mercadopago.com/point/integration-api/devices/${MP_DEVICE_ID_LOCAL}`;
//     const response = await fetch(deviceUrl, {
//       headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN_LOCAL}` },
//     });

//     console.log(`📡 Resposta API Point: Status ${response.status}`);

//     if (response.ok) {
//       const device = await response.json();
//       console.log(`✅ Point encontrada:`, device);

//       return res.json({
//         connected: true,
//         id: device.id,
//         operating_mode: device.operating_mode,
//         status: device.status,
//         model: device.model || "Point Smart 2",
//       });
//     } else {
//       const errorData = await response.json();
//       console.error(`❌ Erro ao buscar Point:`, errorData);
//       return res.json({
//         connected: false,
//         error: "Point não encontrada",
//         details: errorData,
//       });
//     }
//   } catch (error) {
//     console.error("❌ Exceção ao verificar Point:", error);
//     res.status(500).json({ connected: false, error: error.message });
//   }
// });

// Limpar TODA a fila de pagamentos da maquininha (chamar após pagamento aprovado)
// app.post("/api/payment/clear-queue", async (req, res) => {
//   // Usa apenas credenciais globais (single-tenant)
//   const MP_ACCESS_TOKEN_LOCAL = MP_ACCESS_TOKEN;
//   const MP_DEVICE_ID_LOCAL = MP_DEVICE_ID;

//   if (!MP_ACCESS_TOKEN_LOCAL || !MP_DEVICE_ID_LOCAL) {
//     return res.json({ success: true, cleared: 0 });
//   }

//   try {
//     console.log(`🧹 [CLEAR QUEUE] Limpando TODA a fila da Point Pro 2...`);

//     const listUrl = `https://api.mercadopago.com/point/integration-api/devices/${MP_DEVICE_ID_LOCAL}/payment-intents`;
//     const listResp = await fetch(listUrl, {
//       headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN_LOCAL}` },
//     });

//     if (!listResp.ok) {
//       return res.json({ success: false, error: "Erro ao listar intents" });
//     }

//     const listData = await listResp.json();
//     const events = listData.events || [];

//     console.log(`🔍 Encontradas ${events.length} intent(s) na fila`);

//     let cleared = 0;

//     for (const ev of events) {
//       const iId = ev.payment_intent_id || ev.id;
//       const state = ev.state;

//       try {
//         const delResp = await fetch(`${listUrl}/${iId}`, {
//           method: "DELETE",
//           headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN_LOCAL}` },
//         });

//         if (delResp.ok || delResp.status === 404) {
//           console.log(`  ✅ Intent ${iId} (${state}) removida`);
//           cleared++;
//         }
//       } catch (e) {
//         console.log(`  ⚠️ Erro ao remover ${iId}: ${e.message}`);
//       }

//       // Pequeno delay entre remoções
//       await new Promise((r) => setTimeout(r, 200));
//     }

//     console.log(
//       `✅ [CLEAR QUEUE] ${cleared} intent(s) removida(s) - Point Pro 2 completamente limpa!`,
//     );

//     res.json({
//       success: true,
//       cleared: cleared,
//       message: `${cleared} pagamento(s) removido(s) da fila`,
//     });
//   } catch (error) {
//     console.error("❌ Erro ao limpar fila:", error.message);
//     res.status(500).json({ success: false, error: error.message });
//   }
// });

// ============================================================================
// FIM DA SEÇÃO DEPRECATED
// ============================================================================

// --- Rotas de IA ---

// --- Rota 1: Sugestão de IA ---
app.post("/api/ai/suggestion", async (req, res) => {
  if (!openai) {
    return res.json({ text: "IA indisponível" });
  }

  try {
    // Busca todos os produtos disponíveis
    const products = await db("products").select(
      "id",
      "name",
      "price",
      "category",
      "stock",
    );

    const availableProducts = products.filter(
      (p) => p.stock === null || p.stock > 0,
    );

    const productList = availableProducts
      .map(
        (p) =>
          `- ${p.name} (${p.category}) - R$ ${p.price} ${
            p.description ? "- " + p.description : ""
          }`,
      )
      .join("\n");

    const systemPrompt = `Você é um vendedor especializado em pelúcias e brinquedos PrimePlush.
🎯 SUA MISSÃO: Recomendar produtos DO NOSSO CATÁLOGO REAL para o cliente.
📋 PRODUTOS QUE TEMOS DISPONÍVEIS AGORA:
${productList}
... (regras ocultas para brevidade) ...`;

    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: req.body.prompt },
      ],
      max_tokens: 150,
    });

    const aiResponse = completion.choices[0].message.content;
    return res.json({ text: aiResponse });
  } catch (e) {
    console.error("[ERRO AI]:", e);
    return res.json({ text: "Sugestão indisponível no momento." });
  }
});

// --- Rota 2: SuperAdmin (Marca recebíveis) ---
app.post(
  "/api/super-admin/receivables/mark-received-by-ids",
  async (req, res) => {
    console.log(
      "[LOG] POST /api/super-admin/receivables/mark-received-by-ids chamado",
    );

    try {
      const superAdminPassword = req.headers["x-super-admin-password"];

      if (!SUPER_ADMIN_PASSWORD) {
        return res.status(503).json({ error: "Super Admin não configurado." });
      }

      if (superAdminPassword !== SUPER_ADMIN_PASSWORD) {
        return res
          .status(401)
          .json({ error: "Acesso negado. Senha inválida." });
      }

      let { orderIds } = req.body;
      if (!orderIds || !Array.isArray(orderIds) || orderIds.length === 0) {
        return res.status(400).json({ error: "orderIds obrigatório (array)" });
      }

      // Evita reprocessar pedidos já repassados (duplo clique, retry, etc.),
      // o que duplicava o valor somado em "Já pago para GiraKids".
      const alreadyReceivedIds = await db("orders")
        .whereIn("id", orderIds)
        .andWhere("repassadoSuperAdmin", 1)
        .pluck("id");
      const alreadyReceivedSet = new Set(alreadyReceivedIds.map(String));
      orderIds = orderIds.filter((id) => !alreadyReceivedSet.has(String(id)));

      if (orderIds.length === 0) {
        return res.status(409).json({
          error: "Estes pedidos já foram repassados anteriormente.",
        });
      }

      const now = new Date().toISOString();
      const updateResult = await db("orders").whereIn("id", orderIds).update({
        repassadoSuperAdmin: 1,
        dataRepasseSuperAdmin: now,
      });

      // Calcula o valor total a receber desses pedidos
      const orders = await db("orders").whereIn("id", orderIds);
      let totalBrutoReceber = 0;
      let valorRecebidoDetalhado = [];
      for (const order of orders) {
        let items = [];
        try {
          items = Array.isArray(order.items)
            ? order.items
            : JSON.parse(order.items);
        } catch {
          items = [];
        }
        let valorRecebidoPedido = 0;
        for (const item of items) {
          let precoBruto = 0;
          let precoVenda = 0;
          const prodId = item.productId || item.id;
          if (item.precoBrutoFixo) {
            // Valores da época da venda, gravados no pedido.
            precoBruto = Number(item.precoBruto) || 0;
            precoVenda = Number(item.price) || 0;
          } else if (prodId) {
            const prod = await db("products").where({ id: prodId }).first();
            precoBruto = prod && prod.priceRaw ? parseFloat(prod.priceRaw) : 0;
            precoVenda = prod && prod.price ? parseFloat(prod.price) : 0;
          } else {
            if (item.precoBruto !== undefined) {
              precoBruto = parseFloat(item.precoBruto);
            }
            if (item.price !== undefined) {
              precoVenda = parseFloat(item.price);
            }
          }
          const quantity = Number(item.quantity) || 1;
          const valueToReceive = (precoVenda - precoBruto) * quantity;
          valorRecebidoPedido += valueToReceive;
          totalBrutoReceber += valueToReceive;
        }
        valorRecebidoDetalhado.push({
          orderId: order.id,
          valorRecebido: valorRecebidoPedido,
        });
      }

      // Insere registro na tabela de recebíveis
      await db("super_admin_receivables").insert({
        amount: totalBrutoReceber,
        order_ids: JSON.stringify(orderIds),
        received_at: now,
      });

      console.log(
        "[DEBUG] Resultado do Update:",
        updateResult,
        "Total Recebido:",
        totalBrutoReceber,
      );

      return res.json({
        success: true,
        message: "Recebíveis marcados como recebidos",
        receivedOrderIds: orderIds,
        dataRepasse: now,
        updateResult,
        totalRecebido: totalBrutoReceber,
        valorRecebidoDetalhado,
      });
    } catch (err) {
      console.error("[LOG] Erro interno:", err);
      return res.status(500).json({
        error: "Erro interno",
        details: err.message,
      });
    }
  },
);

app.post("/api/ai/chat", async (req, res) => {
  if (!openai) {
    console.log(
      "❌ OpenAI não inicializada - OPENAI_API_KEY está configurada?",
    );
    return res.status(503).json({ error: "IA indisponível" });
  }
  try {
    // Busca produtos globais para contexto
    const products = await db("products")
      .select("name", "category", "price")
      .limit(10);

    const productContext = products
      .map((p) => `${p.name} (${p.category})`)
      .join(", ");

    // Contexto fixo para PrimePlush
    const systemPrompt = `Você é um atendente amigável da PrimePlush, uma loja de pelúcias e brinquedos. Ajude os clientes com dúvidas sobre nossos produtos. Alguns dos nossos produtos: ${productContext}`;

    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: req.body.message },
      ],
      max_tokens: 150,
    });
    console.log(`✅ Resposta OpenAI recebida para PrimePlush!`);
    res.json({ text: completion.choices[0].message.content });
  } catch (e) {
    console.error("❌ ERRO OpenAI:", e.message);
    console.error("Detalhes:", e.response?.data || e);
    res.json({ text: "Desculpe, estou com problemas de conexão." });
  }
});

// --- OTIMIZAÇÃO DE FILA DE COZINHA COM IA ---

// Cache da otimização de cozinha
let kitchenCache = {
  orders: [],
  reasoning: "",
  aiEnabled: false,
  lastOrderIds: "", // Hash dos IDs para detectar mudanças
  timestamp: 0,
};

app.get("/api/ai/kitchen-priority", async (req, res) => {
  // Single-tenant

  if (!openai) {
    console.log("❌ OpenAI não inicializada - retornando ordem padrão");
    // Se IA indisponível, retorna ordem cronológica normal
    try {
      const orders = await db("orders")
        .where({ status: "active" })
        .orderBy("timestamp", "asc")
        .select("*");

      return res.json({
        orders: orders.map((o) => ({ ...o, items: parseJSON(o.items) })),
        aiEnabled: false,
        message: "IA indisponível - ordem cronológica",
      });
    } catch (e) {
      return res.status(500).json({ error: "Erro ao buscar pedidos" });
    }
  }

  try {
    // 1. Busca pedidos ativos (não finalizados) - ORDENADOS DO MAIS ANTIGO PARA O MAIS RECENTE
    // Single-tenant: busca todos os pedidos ativos
    const orders = await db("orders")
      .where({ status: "active" })
      .orderBy("timestamp", "asc")
      .select("*");

    if (orders.length === 0) {
      kitchenCache = {
        orders: [],
        reasoning: "",
        aiEnabled: true,
        lastOrderIds: "",
        timestamp: Date.now(),
      };
      return res.json({
        orders: [],
        aiEnabled: true,
        message: "Nenhum pedido pendente",
      });
    }

    // 2. Verifica se houve mudanças (novo pedido ou pedido concluído)
    const currentOrderIds = orders
      .map((o) => o.id)
      .sort()
      .join(",");

    if (kitchenCache.lastOrderIds === currentOrderIds) {
      console.log(
        "♻️ Cache válido - retornando otimização anterior (sem chamar IA)",
      );
      return res.json({
        orders: kitchenCache.orders,
        aiEnabled: kitchenCache.aiEnabled,
        reasoning: kitchenCache.reasoning,
        cached: true,
        cacheAge:
          Math.round((Date.now() - kitchenCache.timestamp) / 1000) + "s",
      });
    }

    console.log("🍳 Mudança detectada - recalculando com IA...");
    console.log(`📋 ${orders.length} pedido(s) na fila`);

    // 2. Busca informações dos produtos para calcular complexidade
    const products = await db("products").select("*");
    const productMap = {};
    products.forEach((p) => {
      productMap[p.id] = p;
    });

    // 3. Prepara dados dos pedidos para IA analisar
    const orderDetails = orders.map((order) => {
      const items = parseJSON(order.items);
      const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);

      // Calcula "peso" do pedido (quantidade x complexidade estimada)
      const categories = items.map(
        (item) => productMap[item.id]?.category || "outro",
      );
      const hasHotFood = categories.some((c) =>
        ["Pastel", "Hambúrguer", "Pizza"].includes(c),
      );
      const hasColdFood = categories.some((c) =>
        ["Bebida", "Suco", "Sobremesa"].includes(c),
      );

      return {
        id: order.id,
        timestamp: order.timestamp,
        customerName: order.userName,
        itemCount: itemCount,
        items: items.map((i) => i.name).join(", "),
        hasHotFood: hasHotFood,
        hasColdFood: hasColdFood,
        observation: order.observation, // Adiciona a observação aqui
        minutesWaiting: Math.round(
          (Date.now() - new Date(order.timestamp).getTime()) / 60000,
        ),
      };
    });

    // 4. Monta prompt para IA otimizar ordem
    const ordersText = orderDetails
      .map(
        (o, idx) =>
          `${idx + 1}. Pedido ${o.id} (${o.customerName})
   - Aguardando: ${o.minutesWaiting} min
   - Itens: ${o.itemCount} (${o.items})
   - Tipo: ${o.hasHotFood ? "🔥 Quente" : ""} ${o.hasColdFood ? "❄️ Frio" : ""}
   ${o.observation ? `- OBS: ${o.observation}` : ""}`,
      )
      .join("\n\n");

    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: `Você é um assistente de cozinha especializado em otimizar a ordem de preparo de pedidos.

⚠️ REGRA FUNDAMENTAL (INEGOCIÁVEL):
Pedido mais antigo (maior tempo de espera) DEVE aparecer PRIMEIRO na fila. SEMPRE!

REGRAS DE PRIORIZAÇÃO (EM ORDEM DE IMPORTÂNCIA):
1. ⏰ TEMPO DE ESPERA É PRIORIDADE MÁXIMA: Pedidos mais antigos (aguardando há mais tempo) DEVEM vir PRIMEIRO na fila
2. 🚨 Pedidos com >10 minutos de espera são CRÍTICOS e NÃO podem ser ultrapassados por nenhum outro
3. 🎯 Pedidos com >5 minutos esperando SÃO PRIORITÁRIOS e devem estar no topo da fila
4. ⚖️ JUSTIÇA: Ordem cronológica (FIFO - First In, First Out) tem prioridade ALTA sobre eficiência
5. ⚡ EXCEÇÃO LIMITADA: Apenas pedidos MUITO rápidos (1 única bebida/suco) podem ser adiantados em 1-2 posições
6. 🔥 Agrupe pedidos similares APENAS se tiverem tempo de espera semelhante (diferença <3 min)

LÓGICA DE ORDENAÇÃO RIGOROSA:
- Ordene SEMPRE do mais antigo (mais minutos esperando) para o mais recente
- O pedido #1 da lista (mais antigo) NUNCA pode sair da posição 1, exceto por bebida única
- Um pedido pode avançar APENAS 1-2 posições, NUNCA vai para o fim da fila
- Só faça micro-ajustes se ganhar eficiência SEM prejudicar quem está esperando há mais tempo
- Um pedido de 15 minutos NUNCA deve ficar atrás de um de 5 minutos
- Um pedido de 8 minutos NUNCA deve ficar atrás de um de 2 minutos
- Respeite a ordem de chegada (FIFO) como BASE ABSOLUTA

LIMITE DE REORDENAÇÃO:
- Pedido pode subir no máximo 2 posições (ex: #5 pode ir para #3, mas não para #1)
- Pedido NUNCA pode descer mais de 2 posições (ex: #2 pode ir para #4, mas não para #7)
- Se não houver ganho claro de eficiência, MANTENHA a ordem original

RESPONDA NO FORMATO JSON:
{
  "priorityOrder": ["order_123", "order_456", ...],
  "reasoning": "Explicação breve da estratégia"
}

Retorne APENAS o JSON, sem texto adicional.`,
        },
        {
          role: "user",
          content: `Otimize a ordem de preparo destes pedidos (ORDENADOS DO MAIS ANTIGO PARA O MAIS RECENTE):\n\n${ordersText}\n\nLEMBRETE: Priorize SEMPRE os pedidos com mais tempo de espera! O primeiro da lista está esperando há mais tempo.`,
        },
      ],
      max_tokens: 500,
      temperature: 0.3,
    });

    const aiResponse = completion.choices[0].message.content.trim();
    console.log("🤖 Resposta IA:", aiResponse);

    // 5. Parse da resposta JSON da IA
    let aiSuggestion;
    try {
      // Remove markdown code blocks se existir
      const cleanJson = aiResponse
        .replace(/```json\n?/g, "")
        .replace(/```\n?/g, "");
      aiSuggestion = JSON.parse(cleanJson);
    } catch (parseError) {
      console.error("❌ Erro ao parsear resposta da IA:", parseError);
      // Fallback: ordem cronológica
      return res.json({
        orders: orders.map((o) => ({ ...o, items: parseJSON(o.items) })),
        aiEnabled: true,
        message: "IA falhou - usando ordem cronológica",
        reasoning: "Erro ao processar sugestão da IA",
      });
    }

    // 6. Reorganiza pedidos conforme IA sugeriu
    const orderMap = {};
    orders.forEach((o) => {
      orderMap[o.id] = o;
    });

    const optimizedOrders = aiSuggestion.priorityOrder
      .map((orderId) => orderMap[orderId])
      .filter((o) => o !== undefined) // Remove IDs inválidos
      .map((o) => ({ ...o, items: parseJSON(o.items) }));

    // 7. VALIDAÇÃO: Garante que pedidos antigos não foram muito atrasados pela IA
    const originalOldest = orders[0]; // Pedido mais antigo (deveria ser o primeiro)
    const optimizedOldestIndex = optimizedOrders.findIndex(
      (o) => o.id === originalOldest?.id,
    );

    // Se o pedido mais antigo foi movido para posição >2, REVERTE para ordem cronológica
    if (optimizedOldestIndex > 2) {
      console.log(
        `⚠️ IA moveu pedido mais antigo (${originalOldest.id}) para posição ${
          optimizedOldestIndex + 1
        } - REVERTENDO para ordem cronológica`,
      );
      return res.json({
        orders: orders.map((o) => ({ ...o, items: parseJSON(o.items) })),
        aiEnabled: false,
        message: "IA tentou atrasar pedido antigo - usando ordem cronológica",
        reasoning: "Segurança: Pedido mais antigo não pode ser muito atrasado",
      });
    }

    console.log(
      `✅ Ordem otimizada pela IA: ${optimizedOrders
        .map((o) => o.id)
        .join(", ")}`,
    );
    console.log(
      `✅ Validação: Pedido mais antigo (${
        originalOldest?.id
      }) está na posição ${optimizedOldestIndex + 1}`,
    );

    // Salva no cache
    kitchenCache = {
      orders: optimizedOrders,
      reasoning: aiSuggestion.reasoning || "Ordem otimizada pela IA",
      aiEnabled: true,
      lastOrderIds: currentOrderIds,
      timestamp: Date.now(),
    };

    res.json({
      orders: optimizedOrders,
      aiEnabled: true,
      reasoning: aiSuggestion.reasoning || "Ordem otimizada pela IA",
      originalOrder: orders.map((o) => o.id),
      optimizedOrder: optimizedOrders.map((o) => o.id),
      cached: false,
    });
  } catch (e) {
    console.error("❌ ERRO na otimização de cozinha:", e.message);

    // Fallback: retorna ordem cronológica
    try {
      const orders = await db("orders")
        .where({ status: "active" })
        .orderBy("timestamp", "asc")
        .select("*");

      res.json({
        orders: orders.map((o) => ({ ...o, items: parseJSON(o.items) })),
        aiEnabled: false,
        message: "Erro na IA - usando ordem cronológica",
        error: e.message,
      });
    } catch (dbError) {
      res.status(500).json({ error: "Erro ao buscar pedidos" });
    }
  }
});

// --- ANÁLISE INTELIGENTE DE ESTOQUE E VENDAS (Admin) ---

app.get("/api/ai/inventory-analysis", async (req, res) => {
  console.log(`📊 [INVENTORY-ANALYSIS] (single-tenant)`);

  if (!openai) {
    return res.status(503).json({ error: "IA indisponível no momento" });
  }

  try {
    console.log(
      `🤖 Iniciando análise inteligente de estoque (single-tenant)...`,
    );

    // 1. Buscar todos os produtos
    const products = await db("products").select("*").orderBy("category");

    // 2. Buscar histórico completo de pedidos pagos
    const orders = await db("orders")
      .whereIn("paymentStatus", ["paid", "approved"])
      .select("*")
      .orderBy("timestamp", "desc");

    // Calcular período de análise
    const oldestOrder =
      orders.length > 0
        ? new Date(orders[orders.length - 1].timestamp)
        : new Date();
    const newestOrder =
      orders.length > 0 ? new Date(orders[0].timestamp) : new Date();
    const daysDiff = Math.ceil(
      (newestOrder - oldestOrder) / (1000 * 60 * 60 * 24),
    );
    const analysisperiod =
      daysDiff > 0
        ? `${daysDiff} dias (desde ${oldestOrder.toLocaleDateString("pt-BR")})`
        : "período completo";

    // 3. Calcular estatísticas de vendas por produto
    const salesStats = {};
    products.forEach((p) => {
      salesStats[p.id] = {
        name: p.name,
        category: p.category,
        price: parseFloat(p.price),
        stock: p.stock,
        totalSold: 0,
        revenue: 0,
        orderCount: 0,
      };
    });

    // Contar vendas
    orders.forEach((order) => {
      const items = parseJSON(order.items);
      items.forEach((item) => {
        if (salesStats[item.id]) {
          salesStats[item.id].totalSold += item.quantity || 1;
          salesStats[item.id].revenue +=
            (item.price || 0) * (item.quantity || 1);
          salesStats[item.id].orderCount += 1;
        }
      });
    });

    // 4. Preparar dados para análise da IA
    const totalRevenue = Object.values(salesStats).reduce(
      (sum, p) => sum + p.revenue,
      0,
    );
    const averageOrderValue =
      orders.length > 0 ? totalRevenue / orders.length : 0;

    const analysisData = {
      totalProducts: products.length,
      totalOrders: orders.length,
      totalRevenue: totalRevenue.toFixed(2),
      averageOrderValue: averageOrderValue.toFixed(2),
      period: analysisperiod,
      products: Object.values(salesStats).map((p) => ({
        name: p.name,
        category: p.category,
        price: p.price,
        stock: p.stock === null ? "ilimitado" : p.stock,
        totalSold: p.totalSold,
        revenue: p.revenue.toFixed(2),
        averagePerOrder:
          p.orderCount > 0 ? (p.totalSold / p.orderCount).toFixed(1) : 0,
      })),
    };

    // Prompt estruturado para a IA
    const prompt = `Você é um consultor de negócios especializado em food service. Analise os dados HISTÓRICOS COMPLETOS de vendas:

📊 RESUMO FINANCEIRO:
- Período analisado: ${analysisData.period}
- Total de produtos no catálogo: ${analysisData.totalProducts}
- Total de pedidos PAGOS: ${analysisData.totalOrders}
- Receita total: R$ ${analysisData.totalRevenue}
- Ticket médio: R$ ${analysisData.averageOrderValue}

📦 DESEMPENHO POR PRODUTO:
${analysisData.products
  .sort((a, b) => parseFloat(b.revenue) - parseFloat(a.revenue))
  .map(
    (p) =>
      `• ${p.name} (${p.category}):
    - Preço: R$ ${p.price}
    - Estoque atual: ${p.stock}
    - Total vendido: ${p.totalSold} unidades
    - Receita gerada: R$ ${p.revenue}
    - Média por pedido: ${p.averagePerOrder}`,
  )
  .join("\n")}

Por favor, forneça uma análise completa e acionável sobre:

1. 🏆 TOP 3 PRODUTOS: Quais são os campeões de venda e por que são importantes para o negócio?

2. 📈 CRESCIMENTO: Quais produtos/categorias têm potencial de crescer ainda mais?

3. 📉 PRODUTOS LENTOS: Quais vendem pouco e devem ser descontinuados ou reformulados?

4. 🚨 GESTÃO DE ESTOQUE: Quais produtos precisam de atenção no estoque (reposição ou ajuste)?

5. 💡 NOVOS PRODUTOS: Baseado no histórico, que novos produtos você recomendaria adicionar ao cardápio?

6. 💰 OTIMIZAÇÃO DE RECEITA: Sugestões práticas para aumentar o faturamento (preços, combos, promoções)?

Seja específico, use dados concretos e foque em AÇÕES PRÁTICAS que o admin pode implementar HOJE.

5. 💰 OPORTUNIDADES DE RECEITA: Ajustes de preço ou combos que podem aumentar o faturamento?

Seja direto, prático e use emojis. Priorize ações que o administrador pode tomar HOJE.`;

    // 6. Chamar OpenAI
    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content:
            "Você é um consultor de negócios especializado em análise de vendas e gestão de estoque para restaurantes e food service. Seja prático, direto e focado em ações.",
        },
        { role: "user", content: prompt },
      ],
      max_tokens: 1500,
      temperature: 0.7,
    });

    const analysis = completion.choices[0].message.content;

    // 7. Retornar análise + dados brutos
    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      period: analysisData.period,
      summary: {
        totalProducts: analysisData.totalProducts,
        totalOrders: analysisData.totalOrders,
        totalRevenue: analysisData.totalRevenue,
        averageOrderValue: analysisData.averageOrderValue,
        lowStock: products.filter((p) => p.stock !== null && p.stock <= 5)
          .length,
        outOfStock: products.filter((p) => p.stock === 0).length,
      },
      analysis: analysis,
      rawData: salesStats, // Para o frontend criar gráficos se quiser
    });
  } catch (error) {
    console.error("❌ Erro na análise de estoque:", error);
    res.status(500).json({
      error: "Erro ao processar análise",
      message: error.message,
    });
  }
});

// ========== SUPER ADMIN DASHBOARD (MULTI-TENANCY) ==========
// Endpoint protegido que ignora filtro de loja e retorna visão global
app.get("/api/super-admin/dashboard", async (req, res) => {
  try {
    // Verifica autenticação de Super Admin via header
    const superAdminPassword = req.headers["x-super-admin-password"];
    if (!SUPER_ADMIN_PASSWORD) {
      return res.status(503).json({
        error:
          "Super Admin não configurado. Defina SUPER_ADMIN_PASSWORD no servidor.",
      });
    }
    if (superAdminPassword !== SUPER_ADMIN_PASSWORD) {
      return res.status(401).json({
        error: "Acesso negado. Senha de Super Admin inválida.",
      });
    }
    console.log("🔐 Super Admin acessando dashboard global...");
    // Single-tenant: estatísticas globais
    const orderCount = await db("orders").count("id as count").first();
    const revenue = await db("orders")
      .whereIn("paymentStatus", ["paid", "authorized"])
      .sum("total as total")
      .first();
    const productCount = await db("products").count("id as count").first();
    const activeOrders = await db("orders")
      .where({ status: "active" })
      .count("id as count")
      .first();
    const globalStats = {
      total_orders: Number(orderCount.count) || 0,
      total_revenue: parseFloat(revenue.total) || 0,
      total_products: Number(productCount.count) || 0,
      total_active_orders: Number(activeOrders.count) || 0,
    };
    console.log(`✅ Dashboard gerado: single-tenant`);
    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      global_stats: globalStats,
    });
  } catch (error) {
    console.error("❌ Erro no Super Admin Dashboard:", error);
    res.status(500).json({
      error: "Erro ao gerar dashboard",
      message: error.message,
    });
  }
});

// 📊 Top 5 Produtos Mais Vendidos de uma Loja
app.get("/api/super-admin/top-products", async (req, res) => {
  try {
    // Verifica autenticação de Super Admin
    const superAdminPassword = req.headers["x-super-admin-password"];

    if (!SUPER_ADMIN_PASSWORD) {
      return res.status(503).json({
        error: "Super Admin não configurado.",
      });
    }

    if (superAdminPassword !== SUPER_ADMIN_PASSWORD) {
      return res.status(401).json({
        error: "Acesso negado. Senha de Super Admin inválida.",
      });
    }

    // Single-tenant
    console.log(`📊 [TOP-PRODUCTS] Buscando top produtos (single-tenant)`);

    // Busca todos os pedidos pagos (single-tenant)
    const orders = await db("orders")
      .whereIn("paymentStatus", ["paid", "authorized"])
      .select("items");

    // Agrupa vendas por produto
    const productSales = {};

    orders.forEach((order) => {
      const items = parseJSON(order.items);
      items.forEach((item) => {
        if (!productSales[item.id]) {
          productSales[item.id] = {
            name: item.name,
            sold: 0,
            revenue: 0,
          };
        }
        productSales[item.id].sold += item.quantity || 1;
        productSales[item.id].revenue +=
          (item.price || 0) * (item.quantity || 1);
        productSales[item.id].orderCount += 1;
      });
    });

    // Converte para array e ordena por quantidade vendida
    const topProducts = Object.values(productSales)
      .sort((a, b) => b.sold - a.sold)
      .slice(0, 5)
      .map((p) => ({
        name: p.name,
        sold: p.sold,
        revenue: parseFloat(p.revenue.toFixed(2)),
      }));

    console.log(`✅ [TOP-PRODUCTS] ${topProducts.length} produtos retornados`);

    res.json(topProducts);
  } catch (error) {
    console.error("❌ Erro ao buscar top products:", error);
    res.status(500).json({
      error: "Erro ao buscar produtos mais vendidos",
      message: error.message,
    });
  }
});

// 📈 Histórico de Vendas (Últimos N Dias)
app.get("/api/super-admin/sales-history", async (req, res) => {
  try {
    // Verifica autenticação de Super Admin
    const superAdminPassword = req.headers["x-super-admin-password"];

    if (!SUPER_ADMIN_PASSWORD) {
      return res.status(503).json({
        error: "Super Admin não configurado.",
      });
    }

    if (superAdminPassword !== SUPER_ADMIN_PASSWORD) {
      return res.status(401).json({
        error: "Acesso negado. Senha de Super Admin inválida.",
      });
    }

    // Single-tenant
    const days = parseInt(req.query.days) || 7;

    console.log(
      `📈 [SALES-HISTORY] Buscando últimos ${days} dias (single-tenant)`,
    );

    // Calcula data inicial
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    // Busca pedidos pagos do período (single-tenant)
    const orders = await db("orders")
      .whereIn("paymentStatus", ["paid", "authorized"])
      .where("timestamp", ">=", startDate.toISOString())
      .select("timestamp", "total");

    // Agrupa por dia
    const salesByDay = {};

    orders.forEach((order) => {
      const date = new Date(order.timestamp);
      const dateStr = date.toISOString().split("T")[0]; // YYYY-MM-DD

      if (!salesByDay[dateStr]) {
        salesByDay[dateStr] = 0;
      }
      salesByDay[dateStr] += parseFloat(order.total) || 0;
    });

    // Converte para array e adiciona nome do dia da semana
    const dayNames = [
      "Domingo",
      "Segunda",
      "Terça",
      "Quarta",
      "Quinta",
      "Sexta",
      "Sábado",
    ];

    const salesHistory = Object.entries(salesByDay)
      .map(([date, value]) => {
        const dateObj = new Date(date + "T12:00:00"); // Meio-dia para evitar problemas de timezone
        return {
          day: dayNames[dateObj.getDay()],
          date: date,
          value: parseFloat(value.toFixed(2)),
        };
      })
      .sort((a, b) => new Date(a.date) - new Date(b.date));

    console.log(`✅ [SALES-HISTORY] ${salesHistory.length} dias com vendas`);

    res.json(salesHistory);
  } catch (error) {
    console.error("❌ Erro ao buscar sales history:", error);
    res.status(500).json({
      error: "Erro ao buscar histórico de vendas",
      message: error.message,
    });
  }
});

// Endpoint para buscar todos os pedidos
app.get("/api/orders", async (req, res) => {
  try {
    const orders = await db("orders").orderBy("timestamp", "desc");
    const parsedOrders = orders.map((o) => ({
      ...o,
      items: typeof o.items === "string" ? JSON.parse(o.items) : o.items,
      total: parseFloat(o.total),
    }));
    res.json(parsedOrders);
  } catch (e) {
    res.status(500).json({ error: "Erro ao buscar pedidos" });
  }
});

// // 🔧 ENDPOINT TEMPORÁRIO: Atualizar credenciais do sushiman1
// app.get("/api/admin/update-sushiman1-credentials", async (req, res) => {
//   try {
//     console.log("🔧 Atualizando credenciais da loja sushiman1...");

//     const newAccessToken =
//       "APP_USR-2380991543282785-120915-186724196695d70b571258710e1f9645-272635919";
//     const newDeviceId = "GERTEC_MP35P__8701012151238699";

//     // Loja única: não atualiza mais tabela stores
//     // Se necessário, atualize as variáveis de ambiente manualmente na Render
//     res.json({
//       success: true,
//       message:
//         "Loja única: atualize as credenciais nas variáveis de ambiente da Render.",
//       mp_access_token: newAccessToken,
//       mp_device_id: newDeviceId,
//     });

//     // Verifica se foi atualizado
//     // Loja única: não busca mais na tabela stores

//     console.log("✅ Credenciais do sushiman1 atualizadas com sucesso!");
//     console.log(
//       `   Access Token: ${updatedStore.mp_access_token.substring(0, 20)}...`,
//     );
//     console.log(`   Device ID: ${updatedStore.mp_device_id}`);

//     res.json({
//       success: true,
//       message: "Credenciais do sushiman1 atualizadas com sucesso!",
//       store: {
//         id: updatedStore.id,
//         name: updatedStore.name,
//         mp_device_id: updatedStore.mp_device_id,
//         mp_access_token: updatedStore.mp_access_token.substring(0, 20) + "...",
//       },
//     });
//   } catch (error) {
//     console.error("❌ Erro ao atualizar credenciais:", error);
//     res.status(500).json({
//       success: false,
//       error: "Erro ao atualizar credenciais",
//       message: error.message,
//     });
//   }
// });

// ==========================================
// PAGAMENTO ONLINE COM SDK MERCADO PAGO
// ==========================================

// Criar preferência de pagamento (Checkout Pro - redireciona para página do MP)
app.post("/api/payment-online/create-preference", async (req, res) => {
  try {
    if (!preferenceClient) {
      return res.status(503).json({
        error: "SDK MercadoPago não configurado",
      });
    }

    const { items, orderId, payerEmail, payerName } = req.body;

    if (!items || items.length === 0) {
      return res.status(400).json({ error: "Items são obrigatórios" });
    }

    // Calcula o total
    const total = items.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0,
    );

    console.log(
      `💳 [ONLINE] Criando preferência de pagamento: R$ ${total.toFixed(2)}`,
    );

    const preference = await preferenceClient.create({
      body: {
        items: items.map((item) => ({
          title: item.name,
          quantity: item.quantity,
          unit_price: item.price,
          currency_id: "BRL",
        })),
        payer: {
          email: payerEmail || "cliente@primeplush.com",
          name: payerName || "Cliente",
        },
        external_reference: orderId,
        back_urls: {
          success: `${process.env.FRONTEND_URL || "https://primeplush.com.br"}/payment-success`,
          failure: `${process.env.FRONTEND_URL || "https://primeplush.com.br"}/payment-failure`,
          pending: `${process.env.FRONTEND_URL || "https://primeplush.com.br"}/payment-pending`,
        },
        auto_return: "approved",
        notification_url: `${process.env.BACKEND_URL || "https://backendprimeplush.onrender.com"}/api/webhooks/mercadopago`,
      },
    });

    console.log(`✅ Preferência criada: ${preference.id}`);

    res.json({
      preferenceId: preference.id,
      initPoint: preference.init_point,
      sandboxInitPoint: preference.sandbox_init_point,
    });
  } catch (error) {
    console.error("❌ Erro ao criar preferência:", error);
    res.status(500).json({
      error: "Erro ao criar preferência de pagamento",
      message: error.message,
    });
  }
});

// Criar pagamento PIX direto (retorna QR Code)
app.post("/api/payment-online/create-pix-direct", async (req, res) => {
  try {
    if (!paymentClient) {
      return res.status(503).json({
        error: "SDK MercadoPago não configurado",
      });
    }

    const { amount, description, orderId, payerEmail } = req.body;

    if (!amount || amount <= 0) {
      return res.status(400).json({ error: "Valor inválido" });
    }

    console.log(`💚 [PIX ONLINE] Gerando QR Code: R$ ${amount.toFixed(2)}`);

    const payment = await paymentClient.create({
      body: {
        transaction_amount: parseFloat(amount),
        description: description || `Pedido ${orderId}`,
        payment_method_id: "pix",
        payer: {
          email: payerEmail || "cliente@primeplush.com",
        },
        external_reference: orderId,
        notification_url: `${process.env.BACKEND_URL || "https://backendprimeplush.onrender.com"}/api/webhooks/mercadopago`,
      },
    });

    console.log(`✅ PIX criado: ${payment.id}`);

    res.json({
      paymentId: payment.id,
      status: payment.status,
      qrCode: payment.point_of_interaction?.transaction_data?.qr_code,
      qrCodeBase64:
        payment.point_of_interaction?.transaction_data?.qr_code_base64,
      ticketUrl: payment.point_of_interaction?.transaction_data?.ticket_url,
    });
  } catch (error) {
    console.error("❌ Erro ao criar PIX:", error);
    res.status(500).json({
      error: "Erro ao criar pagamento PIX",
      message: error.message,
    });
  }
});

// Criar pagamento com cartão de crédito (necessita token do cartão do frontend)
app.post("/api/payment-online/create-card-payment", async (req, res) => {
  try {
    if (!paymentClient) {
      return res.status(503).json({
        error: "SDK MercadoPago não configurado",
      });
    }

    const {
      token,
      amount,
      description,
      orderId,
      installments,
      payerEmail,
      issuerId,
      paymentMethodId,
    } = req.body;

    if (!token || !amount) {
      return res.status(400).json({ error: "Token e valor são obrigatórios" });
    }

    console.log(
      `💳 [CARD ONLINE] Processando pagamento: R$ ${amount.toFixed(2)}`,
    );

    const payment = await paymentClient.create({
      body: {
        transaction_amount: parseFloat(amount),
        token: token,
        description: description || `Pedido ${orderId}`,
        installments: parseInt(installments) || 1,
        payment_method_id: paymentMethodId || "visa",
        issuer_id: issuerId,
        payer: {
          email: payerEmail || "cliente@primeplush.com",
        },
        external_reference: orderId,
        notification_url: `${process.env.BACKEND_URL || "https://backendprimeplush.onrender.com"}/api/webhooks/mercadopago`,
      },
    });

    console.log(`✅ Pagamento cartão criado: ${payment.id}`);
    console.log(`   Status: ${payment.status}`);
    console.log(`   Status Detail: ${payment.status_detail}`);

    res.json({
      paymentId: payment.id,
      status: payment.status,
      statusDetail: payment.status_detail,
      approved: payment.status === "approved",
    });
  } catch (error) {
    console.error("❌ Erro ao processar pagamento:", error);
    res.status(500).json({
      error: "Erro ao processar pagamento com cartão",
      message: error.message,
    });
  }
});

// Verificar status de pagamento (qualquer tipo)
app.get("/api/payment-online/status/:paymentId", async (req, res) => {
  try {
    if (!paymentClient) {
      return res.status(503).json({
        error: "SDK MercadoPago não configurado",
      });
    }

    const { paymentId } = req.params;

    console.log(`🔍 [STATUS ONLINE] Verificando: ${paymentId}`);

    const payment = await paymentClient.get({ id: paymentId });

    console.log(`   Status: ${payment.status}`);

    res.json({
      paymentId: payment.id,
      status: payment.status,
      statusDetail: payment.status_detail,
      approved: payment.status === "approved",
      externalReference: payment.external_reference,
    });
  } catch (error) {
    console.error("❌ Erro ao verificar status:", error);
    res.status(500).json({
      error: "Erro ao verificar status do pagamento",
      message: error.message,
    });
  }
});

// ==========================================

app.put("/api/users/:id", async (req, res) => {
  const { id } = req.params;
  const { name, email, cpf, cep, address, phone, password } = req.body;
  if (!name || !email || !cpf || !cep || !address || !phone || !password) {
    return res.status(400).json({ error: "Todos os campos são obrigatórios" });
  }
  try {
    // Verifica se o usuário existe
    const user = await db("users").where({ id }).first();
    if (!user) {
      return res.status(404).json({ error: "Usuário não encontrado" });
    }
    // Atualiza os dados do usuário
    await db("users")
      .where({ id })
      .update({
        name: name.trim(),
        email: email.trim(),
        cpf: String(cpf).replace(/\D/g, ""),
        cep: cep.trim(),
        address: address.trim(),
        phone: phone.trim(),
        password: hashCustomerPassword(password),
      });
    // Retorna o usuário atualizado
    const updatedUser = await db("users").where({ id }).first();
    res.json({
      success: true,
      user: sanitizeUser(updatedUser),
    });
  } catch (e) {
    console.error("Erro ao atualizar usuário:", e);
    res.status(500).json({ error: "Erro ao atualizar usuário" });
  }
});

// Dummy endpoint para Point Smart 2 (apenas evita erro 404)
app.post("/api/point/configure", (req, res) => {
  res.json({
    success: true,
    message: "Configuração de Point ignorada (dummy endpoint)",
  });
});

// --- Inicialização ---
console.log("🚀 Iniciando servidor...");
Promise.all([initDatabase(), initRedis()])
  .then(() => {
    // Em segundo plano: não atrasa o servidor subir
    migrateCustomerPasswords();
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`✅ Servidor rodando na porta ${PORT}`);
      console.log(
        `🔐 JWT: ${JWT_SECRET ? "Configurado" : "⚠️ NÃO CONFIGURADO"}`,
      );
      console.log(`💾 Cache: ${useRedis ? "Redis" : "Map em memória"}`);
    });
  })
  .catch((err) => {
    console.error("❌ ERRO FATAL ao iniciar servidor:", err);
    process.exit(1);
  });
