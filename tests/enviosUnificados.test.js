import {test} from "node:test";
import assert from "node:assert/strict";
import {normalizarSalida,mapaExacto,normalizarDestinos,verificarDestino} from "../routes/rou_enviosUnificados.js";
import EnvioUnificado from "../models/EnvioUnificado.js";
import Entrada from "../models/Entrada.js";
import Salida from "../models/dbSalidas.js";
import EnvioPedido from "../models/EnvioPedido.js";
import EnvioLote from "../models/EnvioLote.js";
import {MovimientoHuevos} from "../models/Huevos.js";
import DocumentoInventario from "../models/DocumentoInventario.js";
import {ENVIO_UNIFICADO} from "../utils/envioUnificadoInterno.js";
const a="000000000000000000000001",b="000000000000000000000002",c="000000000000000000000003";
const base={pedidos:[],huevos:[],pollos:[],otros:[],observaciones:""};
const fallo=(fn)=>assert.throws(fn,e=>e.estado===400);
test("salida mixta preserva IDs, kilos, piezas, huevos y cantidad",()=>{
  const d=normalizarSalida({...base,pedidos:[{id:a,version:0,articulos:[{articuloId:b,cantidad:2}]}],huevos:[{grupoId:b,unidades:45}],pollos:[{loteId:c,detalles:[{productoId:a,pesoKg:3.22,cantidadPresentaciones:2}]}],otros:[{productoId:b,cantidad:4,origenId:c}]});
  assert.equal(d.pedidos[0].articulos[0].cantidad,2);
  assert.equal(d.huevos[0].unidades,45);
  assert.equal(d.pollos[0].detalles[0].pesoKg,3.22);
  assert.equal(d.otros[0].origenId,c);
});
test("rechaza envíos vacíos, cantidades negativas y huevos no válidos",()=>{
  fallo(()=>normalizarSalida(base));
  fallo(()=>normalizarSalida({...base,otros:[{productoId:a,cantidad:-1}]}));
  fallo(()=>normalizarSalida({...base,huevos:[{grupoId:b,unidades:14}]}));
  fallo(()=>normalizarSalida({...base,pollos:[{loteId:c,detalles:[{productoId:a,pesoKg:1.1234}]}]}));
});
test("no duplica un pedido, producto, grupo, lote u origen de traslado",()=>{
  fallo(()=>normalizarSalida({...base,otros:[{productoId:a,cantidad:1},{productoId:a,cantidad:2}]}));
  fallo(()=>normalizarSalida({...base,otros:[{productoId:a,cantidad:1,origenId:c},{productoId:b,cantidad:2,origenId:c}]}));
  fallo(()=>normalizarSalida({...base,huevos:[{grupoId:a,unidades:15},{grupoId:a,unidades:30}]}));
  fallo(()=>normalizarSalida({...base,pedidos:[{id:a,version:0,articulos:[]}]}));
});
test("recepción exige exactamente todos los identificadores, sin omisiones ni repeticiones",()=>{
  const esperados=[{id:a},{id:b}];
  assert.equal(mapaExacto([{id:b,revisado:true},{id:a,revisado:true}],esperados).size,2);
  fallo(()=>mapaExacto([{id:a}],esperados));
  fallo(()=>mapaExacto([{id:a},{id:a}],esperados));
  fallo(()=>mapaExacto([{id:a},{id:c}],esperados));
});
test("los modelos conservan el vínculo del envío en su esquema",()=>{
  for(const Modelo of [Entrada,Salida,EnvioPedido,EnvioLote,MovimientoHuevos,DocumentoInventario]){
    assert.ok(Modelo.schema.path("envioUnificadoId"),Modelo.modelName);
  }
  assert.equal(typeof ENVIO_UNIFICADO,"symbol");
  const documento=new EnvioUnificado({_id:a,fecha:new Date(),numero:"SAL-T-TEST",huella:"abc",enviadoPor:b,nombreEnvio:"Prueba"});
  assert.equal(documento.estado,"EN_TRANSITO");
  assert.equal(documento.validateSync(),undefined);
});

const origen={productoId:a,catalogoOrigen:true,descripcion:"GALLETAS A GRANEL",medida:"KILO",cantidad:5,origenTipo:"PRODUCCION_MONASTERIO"};
const bolsa={_id:b,descripcion:"GALLETAS 250G",medida:"UNIDAD",origen:"PRODUCCION_MONASTERIO"};
test("despacho usa el ID del Monasterio sin exigir un equivalente en Tiendita",()=>{
  const d=normalizarSalida({...base,otros:[{productoId:a,cantidad:5,catalogoOrigen:true,modoOrigen:"EXISTENCIAS"}]});
  assert.deepEqual(d.otros,[{productoId:a,cantidad:5,catalogoOrigen:true,modoOrigen:"EXISTENCIAS"}]);
  fallo(()=>normalizarSalida({...base,otros:[{productoId:a,cantidad:1,catalogoOrigen:true,modoOrigen:"INVENTADO"}]}));
  fallo(()=>normalizarSalida({...base,otros:[{productoId:a,cantidad:1,catalogoOrigen:true,modoOrigen:"EXISTENCIAS",origenId:b}]}));
});
test("cinco kilos pueden recibirse como veinte bolsas de 250 g",()=>{
  const r=normalizarDestinos(origen,{cantidadRecibida:5,conversion:"1 kg = 4 bolsas",destinos:[{productoId:b,cantidad:20,cantidadOrigen:5}]});
  assert.equal(r.q,5);
  assert.equal(r.destinos[0].cantidad,20);
  assert.doesNotThrow(()=>verificarDestino(origen,r.destinos[0],bolsa,r.conversion));
  fallo(()=>verificarDestino(origen,r.destinos[0],bolsa,""));
});
test("reparto en presentaciones distintas conserva toda la cantidad de origen",()=>{
  const r=normalizarDestinos(origen,{cantidadRecibida:5,conversion:"Bolsas de 250 y 500 g",destinos:[{productoId:b,cantidad:12,cantidadOrigen:3},{productoId:c,cantidad:4,cantidadOrigen:2}]});
  assert.equal(r.destinos.length,2);
  fallo(()=>normalizarDestinos(origen,{cantidadRecibida:5,destinos:[{productoId:b,cantidad:20,cantidadOrigen:4}]}));
  fallo(()=>normalizarDestinos(origen,{cantidadRecibida:5,destinos:[{productoId:b,cantidad:12,cantidadOrigen:3},{productoId:b,cantidad:4,cantidadOrigen:2}]}));
  fallo(()=>normalizarDestinos(origen,{cantidadRecibida:5}));
});
test("faltantes justificados no generan entradas por lo no recibido",()=>{
  const r=normalizarDestinos(origen,{cantidadRecibida:0,observaciones:"No llegó",destinos:[]});
  assert.equal(r.destinos.length,0);
  fallo(()=>normalizarDestinos(origen,{cantidadRecibida:4,destinos:[{productoId:b,cantidad:16,cantidadOrigen:4}]}));
  fallo(()=>normalizarDestinos(origen,{cantidadRecibida:6,observaciones:"Extra",destinos:[{productoId:b,cantidad:24,cantidadOrigen:6}]}));
  fallo(()=>verificarDestino(origen,{cantidadOrigen:5,cantidad:2.5},bolsa,"Conversión"));
});
test("conversión física entre kilos y gramos no acepta magnitudes falsas",()=>{
  const gramos={...bolsa,medida:"GRAMO"};
  assert.doesNotThrow(()=>verificarDestino(origen,{cantidadOrigen:5,cantidad:5000},gramos,"5 kg = 5000 g"));
  fallo(()=>verificarDestino(origen,{cantidadOrigen:5,cantidad:50000},gramos,"Error"));
  fallo(()=>verificarDestino(origen,{cantidadOrigen:5,cantidad:10},{...gramos,medida:"KILO"},"Error"));
  assert.throws(()=>verificarDestino(origen,{cantidadOrigen:5,cantidad:20},{...bolsa,origen:"COMPRADO"},"Conversión"),e=>e.estado===409);
});
test("recepción del formato antiguo sigue disponible",()=>{
  const viejo={productoId:b,descripcion:"Galletas",medida:"UNIDAD",cantidad:4};
  const r=normalizarDestinos(viejo,{cantidadRecibida:4});
  assert.deepEqual(r.destinos,[{productoId:b,cantidad:4,cantidadOrigen:4}]);
  const nuevo=normalizarDestinos(viejo,{cantidadRecibida:4,conversion:"Cambio de envase",destinos:[{productoId:c,cantidad:8,cantidadOrigen:4}]});
  assert.equal(nuevo.destinos[0].productoId,c);
});
