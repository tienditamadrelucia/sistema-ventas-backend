import express from "express";
import cors from "cors";
import { conectarDB } from "./db/conexion.js";

import usuarios from "./routes/usuarios.js";
import categorias from "./routes/categorias.js";
import productos from "./routes/productos.js";
import entradas from "./routes/entradas.js";
import salidas from "./routes/rou_salidas.js";
import inventario from "./routes/rou_inventario.js";
import clientes from "./routes/clientes.js";
import credito from "./routes/credito.js";
import xvendidos from "./routes/xvendidos.js";
import pagos from "./routes/pagos.js";
import vueltos from "./routes/vueltos.js";
import logsRoutes from "./routes/logs.js";
import movimientos from "./routes/rou_movimientos.js";
import tasas from "./routes/rou_tasas.js";
import moneda from "./routes/rou_moneda.js";
import reservaRoutes from "./routes/rou_reserva.js";
import ventas from "./routes/rou_ventas.js";
import vendidos from "./routes/rou_vendidos.js";
import gastos from "./routes/rou_gastos.js";
import ingresos from "./routes/rou_ingresos.js";
import caja from "./routes/rou_caja.js";
import TipoGastos from "./routes/rou_tipogastos.js";
import TipoIngresos from "./routes/rou_tipoingresos.js";
import adminRoutes from "./routes/rou_integra.js";
import repentradas from "./routes/entradas.js";
import repsalidas from "./routes/rou_salidas.js";
import repinventa from "./routes/rou_inventario.js";
import resumenventas from "./routes/rou_ventas.js";
import cierreMes from "./routes/rou_cierreMes.js";
import actividadProductivaRoutes from "./routes/rou_actividadProductiva.js";
import participacionesRoutes from "./routes/rou_participaciones.js";
import session from "express-session";
import MongoStore from "connect-mongo";
import path from "path";
import { fileURLToPath } from "url";
import lotesCrianzaRoutes from "./routes/lotesCrianza.js";
import enviosLoteRoutes from "./routes/enviosLote.js";
import huevosRoutes from "./routes/huevos.js";
import {
  protegerVendidoHuevos
} from "./utils/inventarioHuevos.js";
import documentosInventarioRoutes from "./routes/documentosInventario.js";
import cierreInventarioRoutes from "./routes/cierreInventario.js";
import pedidosRoutes from "./routes/rou_pedidos.js";
import preventasRoutes from "./routes/rou_preventas.js";
import enviosUnificadosRoutes from "./routes/rou_enviosUnificados.js";
import conciliacionBancariaRoutes from "./routes/rou_conciliacionBancaria.js";

const app = express();
const TIEMPO_INACTIVIDAD = 30 * 60 * 1000;
app.set("trust proxy", 1);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ⭐ CORS CORRECTO PARA RENDER + VERCEL
app.use(cors({
  origin: [
    "http://localhost:3000",
    "http://localhost:5173",
    "https://sistema-ventas-frontend-tan.vercel.app"
  ],
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true
}));

// app.options("*", ...)
   app.options("/api", (req, res) => { // Cambia "*"' por una ruta específica.
     res.header("Access-Control-Allow-Origin", req.headers.origin || "*");
     res.header("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
     res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
     res.sendStatus(200);
   });

// CONTROL DEL TAMAÑO DE SOLICITUDES JSON
const jsonGeneral=express.json();

app.use((req,res,next)=>{
  if(/^\/api\/conciliacion-bancaria(?:\/|$)/i.test(req.path)){
    return next();
  }
  return jsonGeneral(req,res,next);
});


// ⭐ 1. PRUEBA PARA SABER SI EXPRESS ESTÁ VIVO
app.get("/api/ping", (req, res) => {
  res.json({ ok: true });
});

// ⭐ 2. CONECTAR DB Y LUEGO LEVANTAR SERVIDOR
(async () => {
  try {
    await conectarDB();

    // ⭐ SESIONES SEGURAS
    if (!process.env.SESSION_SECRET) {
      throw new Error("Falta configurar SESSION_SECRET");
    }

    app.use(
      session({
        name: "sistemaventas.sid",
        secret: process.env.SESSION_SECRET,
        resave: false,
        saveUninitialized: false,
        rolling: true,

        store: MongoStore.create({
          mongoUrl: process.env.MONGO_URI,
          collectionName: "sesiones"
        }),

        cookie: {
          httpOnly: true,
          secure: true,
          sameSite: "none",
          maxAge: 8 * 60 * 60 * 1000
        }
      })
    ); 

    // CONTROL GLOBAL DE INACTIVIDAD
app.use((req, res, next) => {
  const ruta = req.path;
  if (
    ruta === "/api/usuarios/login" ||
    ruta === "/api/usuarios/logout" ||
    req.method === "OPTIONS"
  ) return next();

  if (!ruta.startsWith("/api/") && !ruta.startsWith("/admin")) {
    return next();
  }

  const sesion = req.session;

  if (!sesion?.usuarioId) {
    return res.status(401).json({
      ok: false,
      codigo: "SESION_EXPIRADA",
      mensaje: "Debe iniciar sesión nuevamente."
    });
  }

  if (!sesion.ultimaActividad) {
    sesion.ultimaActividad = Date.now();
  }

  if (Date.now() - sesion.ultimaActividad >= TIEMPO_INACTIVIDAD) {
    return sesion.destroy(error => {
      if (error) {
        console.error("Error cerrando sesión:", error);
        return res.status(500).json({
          ok: false,
          mensaje: "Error cerrando la sesión"
        });
      }

      res.clearCookie("sistemaventas.sid", {
        httpOnly: true,
        secure: true,
        sameSite: "none",
        path: "/"
      });

      return res.status(401).json({
        ok: false,
        codigo: "SESION_EXPIRADA",
        mensaje: "Su sesión ha finalizado por inactividad."
      });
    });
  }

  next();
});

    // ⭐ 3. MONTAR RUTAS SOLO DESPUÉS DE LA DB
    app.use("/api/usuarios", usuarios);
    app.use("/api/categorias", categorias);
    app.use("/api/productos", productos);
    app.use("/uploads", express.static(path.join(__dirname, "uploads")));
    app.use("/api/entradas", entradas);
    app.use("/api/salidas", salidas);
    app.use("/api/inventario", inventario);    
    app.use("/api/clientes", clientes);
    app.use("/api/credito", credito);
    //app.use("/api/xvendidos", xvendidos);
    app.use("/api/pagos", pagos);
    app.use("/api/vueltos", vueltos);    
    app.use("/api/logs", logsRoutes);
    //app.use("/api/login", loginRoutes);
    app.use("/api/movimientos", movimientos);
    app.use("/api/tasas", tasas);
    //app.use("/api/ventas", ventasRouter);
    //app.use("/api/vendidos", vendidosRouter);
    app.use("/api/vendidos", protegerVendidoHuevos, vendidos);  
    app.use("/api/ventas", ventas);    
    app.use("/api/moneda", moneda);
    app.use("/api/facturas", reservaRoutes);
    app.use("/api/gastos", gastos);
    app.use("/api/ingresos", ingresos);
    app.use("/api/caja", caja);  
    app.use("/api/conciliacion-bancaria", conciliacionBancariaRoutes); 
    app.use("/api/tipogastos", TipoGastos);
    app.use("/api/tipoingresos", TipoIngresos);
    app.use("/admin", adminRoutes);
    app.use("/api", cierreMes);
    app.use("/api/actividad-productiva", actividadProductivaRoutes);
    app.use("/api/participaciones", participacionesRoutes);
    app.use("/api/lotes-crianza", lotesCrianzaRoutes);
    app.use("/api/envios-lote", enviosLoteRoutes);
    app.use("/api/huevos", huevosRoutes);
    app.use("/api/documentos-inventario", documentosInventarioRoutes);
    app.use("/api/cierre-inventario", cierreInventarioRoutes);    
    app.use("/api/pedidos", pedidosRoutes);
    app.use("/api/preventas", preventasRoutes);
    app.use("/api/envios-unificados",enviosUnificadosRoutes);

    // ⭐ 4. MANEJO GLOBAL DE ERRORES
    app.use((err, req, res, next) => {
      console.error("ERROR GLOBAL:", err);
      res.status(500).json({
        ok: false,
        mensaje: "Error interno del servidor",
        detalle: err.message
      });
    });

    // ⭐ 5. LEVANTAR SERVIDOR
    const PORT = process.env.PORT || 4000;
    app.listen(PORT, () => {
      console.log("🚀 Servidor backend en puerto", PORT);
    }); 

  } catch (error) {
    console.error("❌ ERROR CONECTANDO A LA DB:", error);
  }
})();


