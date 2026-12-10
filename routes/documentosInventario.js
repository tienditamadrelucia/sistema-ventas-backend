import express from "express";
import {autenticar} from "../utils/controlCaja.js";
import {operacionDocumento} from "../utils/operacionDocumentoInventario.js";
import {
  opcionesDocumentos,
  listarDocumentos,
  obtenerDocumento,
  crearDocumento,
  revisarDocumento,
  eliminarDocumento,
  modificarCantidadArticulo,
  eliminarArticulo,
  agregarArticulo
} from "../controllers/documentosInventario.js";
const router=express.Router();
router.use(autenticar);
router.get("/opciones",opcionesDocumentos);
router.get("/",listarDocumentos);
router.get("/:id",obtenerDocumento);
router.post("/",operacionDocumento(crearDocumento));
router.post("/:id/revision",operacionDocumento(revisarDocumento));
router.post("/:id/articulos",operacionDocumento(agregarArticulo));
router.patch("/:id/articulos/:articuloId",operacionDocumento(modificarCantidadArticulo));
router.delete("/:id/articulos/:articuloId",operacionDocumento(eliminarArticulo));
router.delete("/:id",operacionDocumento(eliminarDocumento));
export default router;