import express from 'express';
import mongoose from 'mongoose';

import { Appointment } from '../models/Appointment.js';
import { Slot } from '../models/Slot.js';
import { Doctor } from '../models/Doctor.js';

import { parseOffsetPagination, parseCursorPagination, buildNextCursorFromDocs } from '../utils/pagination.js';
import { buildEtag, handleIfNoneMatch, requireIfMatch } from '../utils/etag.js';
import { httpError } from '../utils/httpErrors.js';

import { beginIdempotentRequest, finalizeIdempotentRequest } from '../middlewares/idempotency.js';

import { writeAudit } from '../services/auditService.js';
import { chargePayment } from '../services/paymentService.js';
import { sendSms } from '../services/smsService.js';

export const appointmentsRouter = express.Router();

// GET /appointments?doctorId=&patientId=&status=&mode=offset&page=&limit=
// GET /appointments?mode=cursor&cursor=&limit=
appointmentsRouter.get('/', async (req, res, next) => {
  try {
    const { doctorId, patientId, status, mode = 'offset' } = req.query;
    
    // Build filter - only include fields if provided
    const filter = {};
    if (doctorId) filter.doctorId = doctorId;
    if (patientId) filter.patientId = patientId;
    if (status) filter.status = status;

    if (mode === 'cursor') {
      const { cursor, limit } = parseCursorPagination(req.query);
      let query = Appointment.find(filter);
      
      if (cursor) {
        query = query.where({
          $or: [
            { createdAt: { $lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, _id: { $lt: cursor.id } }
          ]
        });
      }
      
      const appointments = await query.sort({ createdAt: -1, _id: -1 }).limit(limit);
      // Only return nextCursor if we got a full page (might have more)
      const nextCursor = appointments.length < limit ? null : buildNextCursorFromDocs(appointments);
      
      res.json({
        paginationType: "cursor",
        nextCursor,
        limit: Number(limit),
        items: appointments
      });
    } else {
      const { page, limit } = parseOffsetPagination(req.query);
      const appointments = await Appointment.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit);
      const total = await Appointment.countDocuments(filter);
      
      res.json({
        paginationType: "offset",
        page: Number(page),
        limit: Number(limit),
        total,
        items: appointments
      });
    }
  } catch (err) {
    next(err);
  }
});

// GET /appointments/:id (ETag + If-None-Match)
appointmentsRouter.get('/:id', async (req, res, next) => {
  try {
    const appointment = await Appointment.findById(req.params.id);
    if (!appointment) return res.status(404).json({ message: "Appointment not found" });
    
    const etag = buildEtag({ prefix: "appointment", id: appointment._id, updatedAt: appointment.updatedAt });
    res.set("ETag", etag);
    
    if (handleIfNoneMatch(req, etag)) {
      return res.status(304).end();
    }
    
    res.json(appointment);
  } catch (err) {
    next(err);
  }
});

// POST /appointments  (Idempotency-Key required)
// body: { patientId, doctorId, slotId, notes? }
appointmentsRouter.post('/', async (req, res, next) => {
  let idempotencyRecord = null;
  
  try {
    const { patientId, doctorId, slotId, notes = '' } = req.body;
    
    // Validate required fields
    if (!patientId || !doctorId || !slotId) {
      return res.status(400).json({ message: "Missing required fields: patientId, doctorId, slotId" });
    }

    // Begin idempotent request (scoped by method + route + patientId)
    const idempotency = await beginIdempotentRequest({
      req,
      scopeParts: ['POST', '/appointments', patientId]
    });

    // Handle replay or in-progress
    if (idempotency.mode === 'REPLAY') {
      res.set('Idempotent-Replay', 'true');
      return res.status(idempotency.record.responseStatus).json(idempotency.record.responseBody);
    }
    
    if (idempotency.mode === 'IN_PROGRESS') {
      return res.status(202).json({ message: "Request still in progress. Please retry later." });
    }

    idempotencyRecord = idempotency.record;

    // 1) Validate doctor & slot
    const doctor = await Doctor.findById(doctorId);
    if (!doctor) {
      await finalizeIdempotentRequest({ recordId: idempotencyRecord._id, statusCode: 404, body: { message: "Doctor not found" }, success: false });
      return res.status(404).json({ message: "Doctor not found" });
    }

    const slot = await Slot.findById(slotId);
    if (!slot) {
      await finalizeIdempotentRequest({ recordId: idempotencyRecord._id, statusCode: 404, body: { message: "Slot not found" }, success: false });
      return res.status(404).json({ message: "Slot not found" });
    }

    // 2) Atomically book the slot (AVAILABLE -> BOOKED)
    const bookedSlot = await Slot.findOneAndUpdate(
      { _id: slotId, status: 'AVAILABLE' },
      { status: 'BOOKED' },
      { new: true }
    );

    if (!bookedSlot) {
      await finalizeIdempotentRequest({ recordId: idempotencyRecord._id, statusCode: 409, body: { message: "Slot is not available" }, success: false });
      return res.status(409).json({ message: "Slot is not available" });
    }

    // 3) Create appointment
    const appt = await Appointment.create({
      patientId,
      doctorId,
      slotId,
      notes,
      status: 'REQUESTED'
    });

    // 4) Link slot -> appointment
    bookedSlot.appointmentId = appt._id;
    await bookedSlot.save();

    // 5) Process payment
    const paymentResult = await chargePayment({ req, amount: doctor.fee, currency: 'INR' });
    
    if (paymentResult.status === 'FAILED') {
      // Payment failed - mark appointment as PAYMENT_FAILED and free the slot
      appt.status = 'PAYMENT_FAILED';
      await appt.save();
      
      await Slot.findByIdAndUpdate(slotId, { status: 'AVAILABLE', appointmentId: null });
      
      // Write audit log for payment failure
      await writeAudit({
        req,
        action: 'payment.failed',
        entityType: 'appointment',
        entityId: appt._id.toString(),
        meta: { paymentResult }
      });

      const responseBody = { message: "Payment failed", appointment: appt, paymentResult };
      await finalizeIdempotentRequest({ recordId: idempotencyRecord._id, statusCode: 402, body: responseBody, success: false });
      return res.status(402).json(responseBody);
    }

    // 6) Confirm appointment
    appt.status = 'CONFIRMED';
    await appt.save();

    // 7) Send SMS notification
    const smsResult = await sendSms({
      req,
      to: patientId,
      message: `Your appointment with Dr. ${doctor.name} is confirmed for ${bookedSlot.startAt}`
    });

    // Write audit log for SMS result
    await writeAudit({
      req,
      action: 'sms.result',
      entityType: 'appointment',
      entityId: appt._id.toString(),
      meta: { smsResult }
    });

    // Write audit log for appointment creation
    await writeAudit({
      req,
      action: 'appointment.created',
      entityType: 'appointment',
      entityId: appt._id.toString(),
      actorType: 'patient',
      actorId: patientId,
      meta: { doctorId, slotId }
    });

    const responseBody = { appointment: appt, paymentResult, smsResult };
    await finalizeIdempotentRequest({ recordId: idempotencyRecord._id, statusCode: 201, body: responseBody, success: true });
    
    res.status(201).json(responseBody);

  } catch (err) {
    // If we have an idempotency record, finalize it as failed
    if (idempotencyRecord) {
      await finalizeIdempotentRequest({ 
        recordId: idempotencyRecord._id, 
        statusCode: err.statusCode || 500, 
        body: { message: err.message }, 
        success: false 
      });
    }
    next(err);
  }
});

// PATCH /appointments/:id  (If-Match required)
// body examples:
// { action: "cancel", reason: "..." }
// { action: "reschedule", newSlotId: "..." }
appointmentsRouter.patch('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { action, reason, newSlotId } = req.body;

    // Find appointment
    const appointment = await Appointment.findById(id);
    if (!appointment) return res.status(404).json({ message: "Appointment not found" });

    const currentEtag = buildEtag({ prefix: "appointment", id: appointment._id, updatedAt: appointment.updatedAt });

    // Check If-Match for optimistic concurrency
    const match = requireIfMatch(req, currentEtag);
    if (!match.valid) {
      if (match.code === 428) return res.status(428).json({ message: "Precondition Required - If-Match header is required" });
      if (match.code === 412) return res.status(412).json({ message: "Precondition Failed - resource was modified" });
    }

    if (action === 'cancel') {
      // Free the old slot
      await Slot.findByIdAndUpdate(appointment.slotId, { status: 'AVAILABLE', appointmentId: null });
      
      // Update appointment status
      appointment.status = 'CANCELLED';
      appointment.notes = reason || appointment.notes;
      await appointment.save();

      // Write audit log
      await writeAudit({
        req,
        action: 'appointment.cancelled',
        entityType: 'appointment',
        entityId: appointment._id.toString(),
        actorType: 'patient',
        actorId: appointment.patientId,
        meta: { reason }
      });

      const newEtag = buildEtag({ prefix: "appointment", id: appointment._id, updatedAt: appointment.updatedAt });
      res.set("ETag", newEtag);
      return res.json(appointment);

    } else if (action === 'reschedule') {
      if (!newSlotId) {
        return res.status(400).json({ message: "Missing newSlotId for reschedule" });
      }

      // Check new slot exists and is available
      const newSlot = await Slot.findById(newSlotId);
      if (!newSlot) return res.status(404).json({ message: "New slot not found" });
      
      // Atomically book the new slot
      const bookedNewSlot = await Slot.findOneAndUpdate(
        { _id: newSlotId, status: 'AVAILABLE' },
        { status: 'BOOKED', appointmentId: appointment._id },
        { new: true }
      );

      if (!bookedNewSlot) {
        return res.status(409).json({ message: "New slot is not available" });
      }

      // Free the old slot
      await Slot.findByIdAndUpdate(appointment.slotId, { status: 'AVAILABLE', appointmentId: null });

      // Update appointment with new slot
      const oldSlotId = appointment.slotId;
      appointment.slotId = newSlotId;
      await appointment.save();

      // Write audit log
      await writeAudit({
        req,
        action: 'appointment.rescheduled',
        entityType: 'appointment',
        entityId: appointment._id.toString(),
        actorType: 'patient',
        actorId: appointment.patientId,
        meta: { oldSlotId: oldSlotId.toString(), newSlotId }
      });

      const newEtag = buildEtag({ prefix: "appointment", id: appointment._id, updatedAt: appointment.updatedAt });
      res.set("ETag", newEtag);
      return res.json(appointment);

    } else {
      return res.status(400).json({ message: "Invalid action. Use 'cancel' or 'reschedule'" });
    }

  } catch (err) {
    next(err);
  }
});
