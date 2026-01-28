import express from 'express';
import mongoose from 'mongoose';

import { Doctor } from '../models/Doctor.js';
import { Slot } from '../models/Slot.js';
import { parseOffsetPagination, parseCursorPagination, buildNextCursorFromDocs } from '../utils/pagination.js';
import { buildEtag, handleIfNoneMatch, requireIfMatch } from '../utils/etag.js';
import { encodeCursor } from '../utils/cursor.js';
import { httpError } from '../utils/httpErrors.js';
import { writeAudit } from '../services/auditService.js';

export const doctorsRouter = express.Router();

// GET /doctors?city=&specialty=&page=&limit=
// GET /doctors?mode=cursor&cursor=&limit=
doctorsRouter.get('/', async (req, res, next) => {
  try {
    const { city, specialty, mode = 'offset' } = req.query;
    
    // Build filter - only include fields if provided
    const filter = {};
    if (city) filter.city = city;
    if (specialty) filter.specialty = specialty;

    if (mode === 'cursor') {
      const { cursor, limit } = parseCursorPagination(req.query);
      let query = Doctor.find(filter);
      
      if (cursor) {
        query = query.where({
          $or: [
            { createdAt: { $lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, _id: { $lt: cursor.id } }
          ]
        });
      }
      
      const doctors = await query.sort({ createdAt: -1, _id: -1 }).limit(limit);
      // Only return nextCursor if we got a full page (might have more)
      const nextCursor = doctors.length < limit ? null : buildNextCursorFromDocs(doctors);
      
      res.json({
        paginationType: "cursor",
        nextCursor,
        limit: Number(limit),
        items: doctors
      });
    } else {
      const { page, limit } = parseOffsetPagination(req.query);
      const doctors = await Doctor.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit);
      const total = await Doctor.countDocuments(filter);
      
      res.json({
        paginationType: "offset",
        page: Number(page),
        limit: Number(limit),
        total,
        items: doctors
      });
    }
  } catch (err) {
    next(err);
  }
});

// GET /doctors/:id  (ETag + If-None-Match)
doctorsRouter.get('/:id', async (req, res, next) => {
  try {
    const doctor = await Doctor.findById(req.params.id);
    if (!doctor) return res.status(404).json({ message: "Doctor not found" });

    const etag = buildEtag({ prefix: "doctor", id: doctor._id, updatedAt: doctor.updatedAt });
    res.set("ETag", etag);

    // Check If-None-Match for caching
    if (handleIfNoneMatch(req, etag)) {
      return res.status(304).end();
    }

    res.json(doctor);
  } catch (err) {
    next(err);
  }
});

doctorsRouter.put('/:id', async (req, res, next) => {
  try {
    const doctor = await Doctor.findById(req.params.id);
    if (!doctor) return res.status(404).json({ message: "Doctor not found" });

    const currentEtag = buildEtag({ prefix: "doctor", id: doctor._id, updatedAt: doctor.updatedAt });

    // Check If-Match for optimistic concurrency
    const match = requireIfMatch(req, currentEtag);
    if (!match.valid) {
      if (match.code === 428) return res.status(428).json({ message: "Precondition Required - If-Match header is required" });
      if (match.code === 412) return res.status(412).json({ message: "Precondition Failed - resource was modified" });
    }

    const updatedDoctor = await Doctor.findByIdAndUpdate(req.params.id, req.body, { new: true });
    const newEtag = buildEtag({ prefix: "doctor", id: updatedDoctor._id, updatedAt: updatedDoctor.updatedAt });
    res.set("ETag", newEtag);

    // Write audit log for doctor update
    await writeAudit({
      req,
      action: 'doctor.updated',
      entityType: 'doctor',
      entityId: updatedDoctor._id.toString(),
      meta: { updates: req.body }
    });

    res.json(updatedDoctor);
  } catch (err) {
    next(err);
  }
});

// GET /doctors/:id/availability?date=YYYY-MM-DD&mode=offset&page=1&limit=10
// GET /doctors/:id/availability?date=YYYY-MM-DD&mode=cursor&cursor=&limit=10
// Returns AVAILABLE slots for that date.
doctorsRouter.get('/:id/availability', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { date, mode = 'offset' } = req.query;

    if (!date) {
      return res.status(400).json({ message: "Missing required parameter: date (YYYY-MM-DD)" });
    }

    // Check if doctor exists
    const doctor = await Doctor.findById(id);
    if (!doctor) return res.status(404).json({ message: "Doctor not found" });

    // Parse date range for the given day
    const startOfDay = new Date(date);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date(date);
    endOfDay.setUTCHours(23, 59, 59, 999);

    const filter = {
      doctorId: id,
      status: 'AVAILABLE',
      startAt: { $gte: startOfDay, $lte: endOfDay }
    };

    if (mode === 'cursor') {
      const { cursor, limit } = parseCursorPagination(req.query);
      let query = Slot.find(filter);

      if (cursor) {
        query = query.where({
          $or: [
            { startAt: { $gt: cursor.createdAt } },
            { startAt: cursor.createdAt, _id: { $gt: cursor.id } }
          ]
        });
      }

      const slots = await query.sort({ startAt: 1, _id: 1 }).limit(limit);
      
      // Build nextCursor using startAt - only if we got a full page (might have more)
      let nextCursor = null;
      if (slots.length >= limit && slots.length > 0) {
        const lastSlot = slots[slots.length - 1];
        nextCursor = encodeCursor({ createdAt: lastSlot.startAt, id: lastSlot._id });
      }

      res.json({
        paginationType: "cursor",
        nextCursor,
        limit: Number(limit),
        items: slots
      });
    } else {
      const { page, limit } = parseOffsetPagination(req.query);
      const slots = await Slot.find(filter).sort({ startAt: 1 }).skip((page - 1) * limit).limit(limit);
      const total = await Slot.countDocuments(filter);

      res.json({
        paginationType: "offset",
        page: Number(page),
        limit: Number(limit),
        total,
        items: slots
      });
    }
  } catch (err) {
    next(err);
  }
});
