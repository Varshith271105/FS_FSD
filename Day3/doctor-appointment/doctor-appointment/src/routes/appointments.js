import express from 'express';
import mongoose from 'mongoose';

import { Appointment } from '../models/Appointment.js';
import { Slot } from '../models/Slot.js';
import { Doctor } from '../models/Doctor.js';

import {
  parseOffsetPagination,
  parseCursorPagination,
  buildNextCursorFromDocs
} from '../utils/pagination.js';

import {
  buildEtag,
  handleIfNoneMatch,
  requireIfMatch
} from '../utils/etag.js';

import { httpError } from '../utils/httpErrors.js';

import {
  beginIdempotentRequest,
  finalizeIdempotentRequest
} from '../middlewares/idempotency.js';

import { writeAudit } from '../services/auditService.js';

export const appointmentsRouter = express.Router();

/**
 * ----------------------------------------------------
 * GET /appointments
 * ----------------------------------------------------
 */
appointmentsRouter.get('/', async (req, res, next) => {
  try {
    const { doctorId, patientId, status, mode = 'offset' } = req.query;

    const filter = {};
    if (doctorId) filter.doctorId = doctorId;
    if (patientId) filter.patientId = patientId;
    if (status) filter.status = status;

    if (mode === 'cursor') {
      const pagination = parseCursorPagination(req.query);

      const docs = await Appointment.find({
        ...filter,
        ...pagination.cursorQuery
      })
        .sort({ createdAt: -1, _id: -1 })
        .limit(pagination.limit + 1);

      return res.json({
        items: docs.slice(0, pagination.limit),
        nextCursor: buildNextCursorFromDocs(docs, pagination.limit)
      });
    }

    const pagination = parseOffsetPagination(req.query);

    const docs = await Appointment.find(filter)
      .sort({ createdAt: -1 })
      .skip(pagination.skip)
      .limit(pagination.limit);

    res.json({
      items: docs,
      page: pagination.page,
      limit: pagination.limit,
      total: await Appointment.countDocuments(filter)
    });
  } catch (err) {
    next(err);
  }
});

/**
 * ----------------------------------------------------
 * GET /appointments/:id
 * ----------------------------------------------------
 */
appointmentsRouter.get('/:id', async (req, res, next) => {
  try {
    const appt = await Appointment.findById(req.params.id);
    if (!appt) throw httpError(404, 'Appointment not found');

    const etag = buildEtag({
      prefix: 'appointment',
      id: appt._id,
      updatedAt: appt.updatedAt
    });

    if (handleIfNoneMatch(req, res, etag)) return;

    res.set('ETag', etag).json(appt);
  } catch (err) {
    next(err);
  }
});

/**
 * ----------------------------------------------------
 * POST /appointments (IDEMPOTENT)
 * ----------------------------------------------------
 */
appointmentsRouter.post('/', async (req, res, next) => {
  let idem;

  try {
    // 1️⃣ BEGIN idempotency
    idem = await beginIdempotentRequest({
      req,
      scopeParts: [
        req.method,
        '/appointments'
      ]
    });

    // 🔁 REPLAY (MUST RETURN)
    if (idem.mode === 'REPLAY') {
      res.set('idempotent-replay', 'true');
      return res
        .status(idem.record.responseStatus)
        .json(idem.record.responseBody);
    }

    // ⏳ IN_PROGRESS (MUST RETURN)
    if (idem.mode === 'IN_PROGRESS') {
      return res.status(202).json({ message: 'Request still processing' });
    }

    // 2️⃣ NORMAL execution (NEW)
    const { patientId, doctorId, slotId, notes } = req.body;
    if (!doctorId || !slotId) {
      throw httpError(400, 'Missing required fields');
    }

    const doctor = await Doctor.findById(doctorId);
    if (!doctor) throw httpError(404, 'Doctor not found');

    const slot = await Slot.findOneAndUpdate(
      { _id: slotId, doctorId, status: 'AVAILABLE' },
      { status: 'BOOKED' },
      { new: true }
    );

    if (!slot) throw httpError(409, 'Slot not available');

    const appt = await Appointment.create({
      patientId,
      doctorId,
      slotId,
      notes,
      status: 'CONFIRMED'
    });

    slot.appointmentId = appt._id;
    await slot.save();

    await writeAudit({
      req,
      entityType: 'appointment',
      entityId: appt._id,
      action: 'appointment.created'
    });

    // 3️⃣ FINALIZE FIRST
    await finalizeIdempotentRequest({
      recordId: idem.record._id,
      statusCode: 201,
      body: appt.toJSON()
,
      success: true
    });

    // 4️⃣ SEND RESPONSE ONCE
    return res.status(201).json(appt);
  } catch (err) {
    // ❌ finalize FAILED attempt
    if (idem?.record?._id) {
      await finalizeIdempotentRequest({
        recordId: idem.record._id,
        statusCode: err.statusCode || 500,
        body: { message: err.message },
        success: false
      });
    }

    // rollback slot
    if (req.body?.slotId) {
      await Slot.updateOne(
        { _id: req.body.slotId },
        { status: 'AVAILABLE', appointmentId: null }
      );
    }

    next(err);
  }
});


/**
 * ----------------------------------------------------
 * PATCH /appointments/:id
 * ----------------------------------------------------
 */
appointmentsRouter.patch('/:id', async (req, res, next) => {
  try {
    const appt = await Appointment.findById(req.params.id);
    if (!appt) throw httpError(404, 'Appointment not found');

    requireIfMatch(
      req,
      buildEtag({
        prefix: 'appointment',
        id: appt._id,
        updatedAt: appt.updatedAt
      })
    );

    if (req.body.action === 'cancel') {
      appt.status = 'CANCELLED';
      await appt.save();

      await Slot.updateOne(
        { _id: appt.slotId },
        { status: 'AVAILABLE', appointmentId: null }
      );

      await writeAudit({
        entityType: 'appointment',
        entityId: appt._id,
        action: 'appointment.cancelled'
      });
    } else {
      throw httpError(400, 'Invalid action');
    }

    res.set(
      'ETag',
      buildEtag({
        prefix: 'appointment',
        id: appt._id,
        updatedAt: appt.updatedAt
      })
    );

    res.json(appt);
  } catch (err) {
    next(err);
  }
});
