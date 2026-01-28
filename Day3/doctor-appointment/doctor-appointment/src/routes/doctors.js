import express from 'express';
import mongoose from 'mongoose';

import { Doctor } from '../models/Doctor.js';
import { Slot } from '../models/Slot.js';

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
import { writeAudit } from '../services/auditService.js';

export const doctorsRouter = express.Router();

/**
 * ----------------------------------------------------
 * GET /doctors
 * Offset or Cursor pagination
 * Filters: city, specialty
 * ----------------------------------------------------
 */
doctorsRouter.get('/', async (req, res, next) => {
  try {
    const { city, specialty, mode = 'offset' } = req.query;

    const filter = {};
    if (city) filter.city = city;
    if (specialty) filter.specialty = specialty;

    let docs;
    let pagination;

    if (mode === 'cursor') {
      pagination = parseCursorPagination(req.query);

      docs = await Doctor.find({
        ...filter,
        ...pagination.cursorQuery
      })
        .sort({ createdAt: -1, _id: -1 })
        .limit(pagination.limit + 1);

      const nextCursor = buildNextCursorFromDocs(docs, pagination.limit);

      return res.json({
        items: docs.slice(0, pagination.limit),
        nextCursor
      });
    }

    // OFFSET pagination (default)
    pagination = parseOffsetPagination(req.query);

    docs = await Doctor.find(filter)
      .sort({ createdAt: -1 })
      .skip(pagination.skip)
      .limit(pagination.limit);

    const total = await Doctor.countDocuments(filter);

    res.json({
      items: docs,
      page: pagination.page,
      limit: pagination.limit,
      total
    });
  } catch (err) {
    next(err);
  }
});

/**
 * ----------------------------------------------------
 * GET /doctors/:id
 * ETag + If-None-Match (cache)
 * ----------------------------------------------------
 */
doctorsRouter.get('/:id', async (req, res, next) => {
  try {
    const doctor = await Doctor.findById(req.params.id);
    if (!doctor) throw httpError(404, 'Doctor not found');

    const etag = buildEtag('doctor', doctor);

    // If-None-Match => 304
    if (handleIfNoneMatch(req, res, etag)) return;

    res.set('ETag', etag);
    res.json(doctor);
  } catch (err) {
    next(err);
  }
});

/**
 * ----------------------------------------------------
 * PUT /doctors/:id
 * Requires If-Match (optimistic concurrency)
 * Writes audit log
 * ----------------------------------------------------
 */
doctorsRouter.put('/:id', async (req, res, next) => {
  try {
    const doctor = await Doctor.findById(req.params.id);
    if (!doctor) throw httpError(404, 'Doctor not found');

    // Enforce If-Match header
    requireIfMatch(req, buildEtag('doctor', doctor));

    Object.assign(doctor, req.body);
    await doctor.save();

    const newEtag = buildEtag('doctor', doctor);
    res.set('ETag', newEtag);

    // Audit log
    await writeAudit({
      entityType: 'doctor',
      entityId: doctor._id,
      action: 'doctor.updated',
      meta: { updates: req.body }
    });

    res.json(doctor);
  } catch (err) {
    next(err);
  }
});

/**
 * ----------------------------------------------------
 * GET /doctors/:id/availability
 * Returns AVAILABLE slots for a date
 * Offset or Cursor pagination
 * ----------------------------------------------------
 */
doctorsRouter.get('/:id/availability', async (req, res, next) => {
  try {
    const { date, mode = 'offset' } = req.query;
    if (!date) throw httpError(400, 'Missing date');

    const doctorId = req.params.id;
    if (!mongoose.isValidObjectId(doctorId)) {
      throw httpError(400, 'Invalid doctorId');
    }

    const dayStart = new Date(`${date}T00:00:00.000Z`);
    const dayEnd = new Date(`${date}T23:59:59.999Z`);

    const baseQuery = {
      doctorId,
      status: 'AVAILABLE',
      startAt: { $gte: dayStart, $lte: dayEnd }
    };

    let docs;
    let pagination;

    if (mode === 'cursor') {
      pagination = parseCursorPagination(req.query);

      docs = await Slot.find({
        ...baseQuery,
        ...pagination.cursorQuery
      })
        .sort({ startAt: 1, _id: 1 })
        .limit(pagination.limit + 1);

      const nextCursor = buildNextCursorFromDocs(docs, pagination.limit);

      return res.json({
        items: docs.slice(0, pagination.limit),
        nextCursor
      });
    }

    // OFFSET pagination
    pagination = parseOffsetPagination(req.query);

    docs = await Slot.find(baseQuery)
      .sort({ startAt: 1 })
      .skip(pagination.skip)
      .limit(pagination.limit);

    const total = await Slot.countDocuments(baseQuery);

    res.json({
      items: docs,
      page: pagination.page,
      limit: pagination.limit,
      total
    });
  } catch (err) {
    next(err);
  }
});
