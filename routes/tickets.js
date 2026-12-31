const express = require('express');
const router = express.Router();
const Ticket = require('../models/Ticket');
const Cliente = require('../models/Cliente');
const MovimientoCuentaCorriente = require('../models/MovimientoCuentaCorriente');
const sequelize = require('../config/database');
const { verificarToken, verificarRol } = require('../middleware/authMiddleware');

router.use(verificarToken);

router.post('/', async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const {
      productos,
      descuento,
      total,
      pago_recibido = 0,
      vuelto = 0,
      entrega = 0,
      id_cliente = null,
      tipo_pago = 'contado',
      id_vendedor = null
    } = req.body;

    const nuevoTicket = await Ticket.create({
      productos,
      descuento: parseFloat(descuento) || 0,
      total: parseFloat(total),
      pago_recibido: parseFloat(pago_recibido),
      vuelto: parseFloat(vuelto),
      entrega: parseFloat(entrega),
      id_cliente: id_cliente || null,
      tipo_pago,
      id_vendedor: id_vendedor || null
    }, { transaction });

    const esCuentaCorriente = tipo_pago === 'cuenta_corriente' || tipo_pago === 'cuenta_corriente_parcial';
    if (esCuentaCorriente && id_cliente) {
      const cliente = await Cliente.findByPk(id_cliente, { transaction });

      if (!cliente) {
        await transaction.rollback();
        return res.status(400).json({ error: 'Cliente no encontrado' });
      }

      if (!cliente.es_cuenta_corriente) {
        await transaction.rollback();
        return res.status(400).json({ error: 'Este cliente no tiene cuenta corriente habilitada' });
      }

      const saldoAnterior = parseFloat(cliente.saldo_cuenta_corriente) || 0;
      const totalTicket = parseFloat(total);
      const entregaParcial = parseFloat(entrega);

      const montoACredito = totalTicket - entregaParcial;
      const saldoNuevo = saldoAnterior + montoACredito;

      if (cliente.limite_credito && saldoNuevo > parseFloat(cliente.limite_credito)) {
        await transaction.rollback();
        const disponible = parseFloat(cliente.limite_credito) - saldoAnterior;
        return res.status(400).json({
          error: 'Límite de crédito excedido',
          saldo_actual: saldoAnterior,
          limite_credito: cliente.limite_credito,
          credito_disponible: disponible,
          monto_solicitado: montoACredito
        });
      }

      await cliente.update({
        saldo_cuenta_corriente: saldoNuevo
      }, { transaction });

      await MovimientoCuentaCorriente.create({
        id_cliente: parseInt(id_cliente),
        id_ticket: nuevoTicket.id_ticket,
        tipo_movimiento: 'venta',
        monto: totalTicket,
        descripcion: `Venta - Ticket #${nuevoTicket.id_ticket}`,
        saldo_anterior: saldoAnterior,
        saldo_actual: saldoAnterior + totalTicket,
        id_usuario_registro: id_vendedor
      }, { transaction });

      if (entregaParcial > 0) {
        await MovimientoCuentaCorriente.create({
          id_cliente: parseInt(id_cliente),
          id_ticket: nuevoTicket.id_ticket,
          tipo_movimiento: 'entrega_parcial',
          monto: entregaParcial,
          descripcion: `Entrega efectivo - Ticket #${nuevoTicket.id_ticket}`,
          saldo_anterior: saldoAnterior + totalTicket,
          saldo_actual: saldoNuevo,
          id_usuario_registro: id_vendedor
        }, { transaction });
      }
    }

    await transaction.commit();

    const ticketCompleto = await Ticket.findByPk(nuevoTicket.id_ticket, {
      include: [
        {
          model: Cliente,
          as: 'cliente',
          attributes: ['id_cliente', 'nombre', 'saldo_cuenta_corriente', 'limite_credito']
        }
      ]
    });

    res.status(201).json({
      ticket: ticketCompleto,
      mensaje: tipo_pago === 'cuenta_corriente' ? 'Venta registrada en cuenta corriente' : 'Venta de contado registrada'
    });

  } catch (error) {
    console.error('Error al guardar el ticket:', error);
    await transaction.rollback();
    res.status(500).json({
      error: 'Error al guardar el ticket',
      details: error.message
    });
  }
});

router.get('/', async (req, res) => {
  try {
    const { incluir_cliente = 'true', limite = 50, id_ticket, desde, hasta } = req.query;
    const { Op } = require('sequelize');

    const where = {};
    if (id_ticket) {
      where.id_ticket = parseInt(id_ticket);
    }
    if (desde || hasta) {
      where.fecha = {};
      if (desde) where.fecha[Op.gte] = new Date(`${desde}T00:00:00`);
      if (hasta) where.fecha[Op.lte] = new Date(`${hasta}T23:59:59.999`);
    }

    const options = {
      where,
      limit: parseInt(limite),
      order: [['fecha', 'DESC']]
    };

    if (incluir_cliente === 'true') {
      options.include = [
        {
          model: Cliente,
          as: 'cliente',
          attributes: ['id_cliente', 'nombre', 'email', 'es_cuenta_corriente'],
          required: false
        },
        {
          model: require('../models/Usuario'),
          as: 'vendedor',
          attributes: ['id_usuario', 'nombre'],
          required: false
        }
      ];
    }

    const tickets = await Ticket.findAll(options);

    res.json(tickets);

  } catch (error) {
    console.error('Error al obtener tickets:', error);
    res.status(500).json({ error: 'Error al obtener los tickets' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const ticket = await Ticket.findByPk(id, {
      include: [
        {
          model: Cliente,
          as: 'cliente',
          attributes: ['id_cliente', 'nombre', 'email', 'telefono', 'saldo_cuenta_corriente', 'limite_credito'],
          required: false
        },
        {
          model: require('../models/Usuario'),
          as: 'vendedor',
          attributes: ['id_usuario', 'nombre'],
          required: false
        }
      ]
    });

    if (!ticket) {
      return res.status(404).json({ error: 'Ticket no encontrado' });
    }

    let movimientos = [];
    if ((ticket.tipo_pago === 'cuenta_corriente' || ticket.tipo_pago === 'cuenta_corriente_parcial') && ticket.id_cliente) {
      movimientos = await MovimientoCuentaCorriente.findAll({
        where: { id_ticket: id },
        order: [['fecha', 'ASC']],
        include: [
          {
            model: require('../models/Usuario'),
            as: 'usuario_registro',
            attributes: ['nombre'],
            required: false
          }
        ]
      });
    }

    res.json({
      ticket,
      movimientos
    });

  } catch (error) {
    console.error('Error al obtener ticket:', error);
    res.status(500).json({ error: 'Error al obtener el ticket' });
  }
});

module.exports = router;
