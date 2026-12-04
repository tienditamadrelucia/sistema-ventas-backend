import express from "express";
import { autenticar } from "../utils/controlCaja.js";
import { vistaPreviaCierreInventario, confirmarCierreInventario } from "../controllers/cierreInventario.js";
const router = express.Router();
router.use(autenticar);
// CONSULTAR CIERRE SIN MODIFICAR DATOS
router.get("/cierre-mes/vista-previa",vistaPreviaCierreInventario);
// CONFIRMAR CIERRE DEFINITIVO
router.post("/cierre-mes",(req,res) => {
  req.body = {...req.body,anio:req.body.anio ?? req.body.año};
  return confirmarCierreInventario(req,res);
});
export default router;