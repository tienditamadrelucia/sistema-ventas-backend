import express from "express";
import {autenticar} from "../utils/controlCaja.js";
import {consultarPagosBancarios} from "../controllers/con_consultaBancaria.js";
import {
  listarCuentasBancarias,inicializarCuentas,
  consultarToleranciaBancaria,guardarToleranciaBancaria,
  listarMovimientosBancarios,registrarMovimientoBancario,
  anularMovimientoBancario
} from "../controllers/con_movimientosBancarios.js";
import {
  sugerirConciliacion,conciliarMovimientoBancario,
  historialConciliacionBancaria,revertirConciliacionBancaria
} from "../controllers/con_conciliacionBancaria.js";
import {
  previsualizarImportacionBancaria,confirmarImportacionBancaria
} from "../controllers/con_importacionBancaria.js";

const router=express.Router();

// =========================================================
// SESIÓN Y PERMISOS
// =========================================================
router.use(autenticar);

router.use((req,res,next)=>{
  if(["GET","HEAD","OPTIONS"].includes(req.method))return next();
  if(req.usuarioCaja?.rol!=="ADMINISTRADOR"){
    return res.status(403).json({
      ok:false,mensaje:"Solo la administradora puede modificar la conciliación bancaria."
    });
  }
  if(!req.is("application/json")){
    return res.status(415).json({
      ok:false,mensaje:"Envíe los datos en formato JSON."
    });
  }
  return next();
});

// LEER EL CUERPO DESPUÉS DE AUTENTICAR Y COMPROBAR LOS PERMISOS
// LA IMPORTACIÓN ADMITE HASTA 2 MB; EL RESTO CONSERVA EL LÍMITE NORMAL
router.use("/importacion",express.json({limit:"2mb"}));
router.use(express.json());

// =========================================================
// CUENTAS BANCARIAS
// =========================================================
router.get("/cuentas",listarCuentasBancarias);
router.post("/cuentas/inicializar",inicializarCuentas);
router.get("/cuentas/:id/tolerancia",consultarToleranciaBancaria);
router.post("/cuentas/:id/tolerancia",guardarToleranciaBancaria);

// =========================================================
// PAGOS ELECTRÓNICOS REGISTRADOS EN EL SISTEMA
// =========================================================
router.get("/pagos",consultarPagosBancarios);

// =========================================================
// MOVIMIENTOS DE LOS ESTADOS BANCARIOS
// =========================================================
router.get("/movimientos",listarMovimientosBancarios);
router.post("/movimientos",registrarMovimientoBancario);
router.post("/movimientos/:id/anular",anularMovimientoBancario);

// =========================================================
// IMPORTACIÓN
// =========================================================
router.post("/importacion/previsualizar",previsualizarImportacionBancaria);
router.post("/importacion/confirmar",confirmarImportacionBancaria);

// =========================================================
// CONCILIAR, CLASIFICAR Y CONSULTAR HISTORIAL
// =========================================================
router.get("/movimientos/:id/sugerencia",sugerirConciliacion);
router.get("/movimientos/:id/historial",historialConciliacionBancaria);
router.post("/movimientos/:id/conciliar",conciliarMovimientoBancario);
router.post("/conciliaciones/:id/revertir",revertirConciliacionBancaria);

// ERRORES DE FORMATO O TAMAÑO DE LA SOLICITUD
router.use((error,req,res,next)=>{
  if(error.type==="entity.too.large"){
    return res.status(413).json({
      ok:false,mensaje:"La solicitud es demasiado grande. Divida la importación en varios lotes."
    });
  }
  if(error.type==="entity.parse.failed"){
    return res.status(400).json({
      ok:false,mensaje:"Los datos enviados no tienen un formato JSON válido."
    });
  }
  return next(error);
});

export default router;
