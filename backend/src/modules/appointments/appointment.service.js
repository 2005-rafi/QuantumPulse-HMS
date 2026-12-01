const mongoose = require('mongoose');
const appointmentRepository = require('./appointment.repository');
const visitService = require('../visits/visit.service');
const Staff = require('../staff/staff.model');
const Department = require('../administration/department.model');
const Patient = require('../patient/patient.model');
const Role = require('../administration/role.model');
const AppError = require('../../core/errors/app-error');
const { withTransaction } = require('../../core/database/transaction');
const sequenceService = require('../../core/database/sequence.service');

const CLINIC_TIMEZONE = 'Asia/Kolkata';

// Helper to convert "HH:mm" to minutes from midnight
const timeToMinutes = (timeStr) => {
  const [hours, minutes] = timeStr.split(':').map(Number);
  return hours * 60 + minutes;
};

// Helper to convert minutes from midnight back to "HH:mm"
const minutesToTime = (minutes) => {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

// Current wall-clock date & time in clinic timezone (Asia/Kolkata)
const getClinicNowParts = () => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: CLINIC_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());

  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const hour = Number(map.hour) === 24 ? 0 : Number(map.hour);
  const minute = Number(map.minute);

  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    currentMinsNow: hour * 60 + minute,
  };
};

// Normalize date input to UTC midnight Date + YYYY-MM-DD string
const normalizeTargetDate = (dateInput) => {
  if (!dateInput) {
    throw new AppError('VALIDATION_002', 'Appointment date is required');
  }
  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const [y, m, d] = trimmed.split('-').map(Number);
      const utcDate = new Date(Date.UTC(y, m - 1, d));
      if (
        isNaN(utcDate.getTime()) ||
        utcDate.getUTCFullYear() !== y ||
        utcDate.getUTCMonth() !== m - 1 ||
        utcDate.getUTCDate() !== d
      ) {
        throw new AppError('VALIDATION_002', 'Invalid date format');
      }
      return { dateObj: utcDate, dateStr: trimmed };
    }
  }
  const parsed = new Date(dateInput);
  if (isNaN(parsed.getTime())) {
    throw new AppError('VALIDATION_002', 'Invalid date format');
  }
  const dateStr = parsed.toISOString().split('T')[0];
  const dateObj = new Date(`${dateStr}T00:00:00.000Z`);
  return { dateObj, dateStr };
};

const assertValidObjectId = (id, label = 'ID') => {
  if (!id || !mongoose.Types.ObjectId.isValid(String(id))) {
    throw new AppError('VALIDATION_002', `Invalid ${label} format`);
  }
};

class AppointmentService {
  // ── 1. AVAILABILITY CALCULATION ───────────────────────────────────────────

  /**
   * Calculates slot availability for a doctor on a given date.
   * @param {string} doctorId - Staff ID of doctor
   * @param {string} departmentId - Department ID
   * @param {string|Date} dateStr - Target date (YYYY-MM-DD or ISO)
   * @returns {Promise<{ slots: Array, schedule: Object|null }>}
   */
  async getAvailableSlots(doctorId, departmentId, dateStr) {
    assertValidObjectId(doctorId, 'doctor ID');
    if (departmentId) {
      assertValidObjectId(departmentId, 'department ID');
    }

    const { dateObj: targetDate, dateStr: normalizedDateStr } = normalizeTargetDate(dateStr);

    // 1. Verify doctor exists and is active
    const doctor = await Staff.findOne({ _id: doctorId, status: 'Active', isDeleted: { $ne: true } }).lean();
    if (!doctor) {
      throw new AppError('NOT_FOUND', 'Doctor not found or inactive');
    }

    if (departmentId) {
      const department = await Department.findOne({ _id: departmentId, status: 'Active' }).lean();
      if (!department) {
        throw new AppError('NOT_FOUND', 'Department not found or inactive');
      }
    }

    // 2. Day of week (0=Sun, 1=Mon, ..., 6=Sat)
    const dayOfWeek = targetDate.getUTCDay();

    // 3. Find doctor schedule for this day
    let schedule = await appointmentRepository.findScheduleByDoctorAndDay(doctorId, departmentId, dayOfWeek);

    // Fallback: If no explicit schedule configured, look for general active schedule or generate standard 09:00-17:00
    let startTime = '09:00';
    let endTime = '17:00';
    let slotDurationMinutes = 15;
    let maxPatientsPerSlot = 1;

    if (schedule) {
      startTime = schedule.startTime;
      endTime = schedule.endTime;
      slotDurationMinutes = schedule.slotDurationMinutes || 15;
      maxPatientsPerSlot = schedule.maxPatientsPerSlot || 1;
    }

    // 4. Generate all potential time slots
    const startMins = timeToMinutes(startTime);
    const endMins = timeToMinutes(endTime);
    const rawSlots = [];

    for (let current = startMins; current + slotDurationMinutes <= endMins; current += slotDurationMinutes) {
      const slotStart = minutesToTime(current);
      const slotEnd = minutesToTime(current + slotDurationMinutes);
      rawSlots.push({
        slotId: `${slotStart}-${slotEnd}`,
        startTime: slotStart,
        endTime: slotEnd,
        capacity: maxPatientsPerSlot,
        bookedCount: 0,
        remainingCapacity: maxPatientsPerSlot,
        status: 'AVAILABLE', // 'AVAILABLE' | 'FULL' | 'PAST'
      });
    }

    // 5. Query existing active appointments for doctor on target date
    const bookedAppointments = await appointmentRepository.findActiveAppointmentsForDoctorOnDate(doctorId, targetDate);

    // 6. Map booked appointments to slots
    const occupancyMap = {};
    bookedAppointments.forEach((appt) => {
      occupancyMap[appt.startTime] = (occupancyMap[appt.startTime] || 0) + 1;
    });

    // 7. Check if date is in the past or today past current time (Asia/Kolkata)
    const istNow = getClinicNowParts();
    const isToday = normalizedDateStr === istNow.dateStr;
    const isPastDate = normalizedDateStr < istNow.dateStr;
    const currentMinsNow = istNow.currentMinsNow;

    const slots = rawSlots.map((slot) => {
      const booked = occupancyMap[slot.startTime] || 0;
      const remaining = Math.max(0, slot.capacity - booked);
      let status = 'AVAILABLE';

      if (remaining <= 0) {
        status = 'FULL';
      } else if (isPastDate || (isToday && timeToMinutes(slot.startTime) < currentMinsNow)) {
        // If slot is on a past date or earlier than current time today, mark as past
        status = 'PAST';
      }

      return {
        ...slot,
        bookedCount: booked,
        remainingCapacity: remaining,
        status,
      };
    });

    return {
      doctorId: String(doctor._id),
      doctorName: doctor.fullName,
      appointmentDate: normalizedDateStr,
      dayOfWeek,
      hasConfiguredSchedule: !!schedule,
      schedule: schedule
        ? {
            startTime: schedule.startTime,
            endTime: schedule.endTime,
            slotDurationMinutes: schedule.slotDurationMinutes,
            maxPatientsPerSlot: schedule.maxPatientsPerSlot,
          }
        : null,
      slots,
    };
  }

  // ── 2. CREATE APPOINTMENT (WITH CONCURRENCY & DOUBLE-BOOKING CHECK) ────────

  async createAppointment(data, createdBy) {
    assertValidObjectId(data?.patientId, 'patient ID');
    assertValidObjectId(data?.departmentId, 'department ID');
    assertValidObjectId(data?.doctorId, 'doctor ID');

    return withTransaction(async (session) => {
      const {
        patientId,
        departmentId,
        doctorId,
        appointmentType = 'SCHEDULED',
        appointmentDate,
        startTime,
        endTime,
        reason,
        notes,
        source = 'RECEPTION',
      } = data;

      // 1. Verify Patient
      const patient = await Patient.findOne({ _id: patientId, isDeleted: { $ne: true } }).session(session);
      if (!patient) {
        throw new AppError('NOT_FOUND', 'Patient record not found');
      }

      // 2. Verify Department
      const department = await Department.findOne({ _id: departmentId, status: 'Active' }).session(session);
      if (!department) {
        throw new AppError('NOT_FOUND', 'Department not found or inactive');
      }

      // 3. Verify Doctor
      const doctor = await Staff.findOne({
        _id: doctorId,
        isDeleted: { $ne: true },
        status: 'Active',
      }).session(session);
      if (!doctor) {
        throw new AppError('NOT_FOUND', 'Doctor not found or inactive');
      }

      // 4. Validate doctor department relationship (if doctor assigned department differs)
      if (doctor.departmentId && String(doctor.departmentId) !== String(departmentId)) {
        // Cross-department check warning/validation
      }

      // 5. Date validation — reject past dates against clinic timezone (Asia/Kolkata)
      const { dateObj: apptDateObj, dateStr: apptDateStr } = normalizeTargetDate(appointmentDate);
      const istNow = getClinicNowParts();

      if (apptDateStr < istNow.dateStr) {
        throw new AppError('VALIDATION_003', 'Cannot book appointments for past dates');
      }

      // 6. Double booking check inside transaction
      // Check schedule capacity
      const dayOfWeek = apptDateObj.getUTCDay();
      const schedule = await appointmentRepository.findScheduleByDoctorAndDay(doctorId, departmentId, dayOfWeek);
      const maxCapacity = schedule?.maxPatientsPerSlot || 1;

      const currentOccupancy = await appointmentRepository.countSlotOccupancy(
        doctorId,
        apptDateObj,
        startTime,
        { session }
      );

      if (currentOccupancy >= maxCapacity) {
        throw new AppError(
          'APPT_001',
          `The selected slot ${startTime} - ${endTime} is already fully booked. Please select another slot.`
        );
      }

      // 7. Generate Sequential Appointment Number (Atomic Zero-Collision)
      const appointmentNumber = await sequenceService.getNextSequence('appointment', 'APT', session);

      const appointmentData = {
        appointmentNumber,
        patientId,
        departmentId,
        doctorId,
        appointmentType,
        appointmentDate: apptDateObj,
        startTime,
        endTime,
        status: 'SCHEDULED',
        reason: reason || '',
        notes: notes || '',
        source,
        createdBy,
      };

      const createdAppointment = await appointmentRepository.create(appointmentData, { session });
      return createdAppointment;
    });
  }

  // ── 3. APPOINTMENT CHECK-IN (INTEGRATING WITH VISIT DOMAIN) ────────────────

  /**
   * Checks in an appointment: converts scheduled appointment into an active OPD Visit.
   * Feeds the existing Visit -> WAITING_TRIAGE -> Nurse workflow.
   * Prevents duplicate Visit creation!
   */
  async checkIn(appointmentId, staffId) {
    assertValidObjectId(appointmentId, 'appointment ID');

    return withTransaction(async (session) => {
      // 1. Fetch appointment
      const appointment = await appointmentRepository.findById(appointmentId, { session });
      if (!appointment) {
        throw new AppError('NOT_FOUND', 'Appointment not found');
      }

      // 2. Validate current status
      if (appointment.status === 'CHECKED_IN' && appointment.visitId) {
        // Idempotency: Return existing visit if already checked in
        return {
          appointment,
          visit: appointment.visitId,
          alreadyCheckedIn: true,
        };
      }

      if (appointment.status === 'CANCELLED') {
        throw new AppError('APPT_003', 'Cannot check in a cancelled appointment');
      }

      if (appointment.status === 'MISSED') {
        throw new AppError('APPT_003', 'Cannot check in an appointment marked as missed');
      }

      if (appointment.status === 'COMPLETED') {
        throw new AppError('APPT_003', 'Appointment has already been completed');
      }

      // 3. Create or Link Visit via existing visitService.createVisit
      const patientId = appointment.patientId._id || appointment.patientId;
      const departmentId = appointment.departmentId?._id || appointment.departmentId;
      const doctorId = appointment.doctorId?._id || appointment.doctorId;

      const visitPayload = {
        patientId,
        departmentId,
        doctorId,
        visitType: 'OPD',
        reasonForVisit: appointment.reason || 'Scheduled Appointment',
      };

      // Call visitService.createVisit with the outer transaction session
      const createdVisit = await visitService.createVisit(visitPayload, staffId, session);

      // 4. Update Appointment record with link to Visit
      const updatedAppointment = await appointmentRepository.updateById(
        appointmentId,
        {
          status: 'CHECKED_IN',
          visitId: createdVisit._id,
          checkedInAt: new Date(),
        },
        { session }
      );

      return {
        appointment: updatedAppointment,
        visit: createdVisit,
        alreadyCheckedIn: false,
      };
    });
  }

  // ── 4. RESCHEDULE APPOINTMENT ─────────────────────────────────────────────

  async rescheduleAppointment(appointmentId, data, staffId) {
    assertValidObjectId(appointmentId, 'appointment ID');

    return withTransaction(async (session) => {
      const { appointmentDate, startTime, endTime, doctorId, departmentId, reason } = data;

      const appointment = await appointmentRepository.findById(appointmentId, { session });
      if (!appointment) {
        throw new AppError('NOT_FOUND', 'Appointment not found');
      }

      if (['CHECKED_IN', 'COMPLETED', 'CANCELLED'].includes(appointment.status)) {
        throw new AppError(
          'APPT_003',
          `Cannot reschedule an appointment in ${appointment.status} status`
        );
      }

      const newDoctorId = doctorId || (appointment.doctorId?._id || appointment.doctorId);
      const newDepartmentId = departmentId || (appointment.departmentId?._id || appointment.departmentId);
      assertValidObjectId(newDoctorId, 'doctor ID');
      assertValidObjectId(newDepartmentId, 'department ID');

      // Validate active doctor and department
      const [department, doctor] = await Promise.all([
        Department.findOne({ _id: newDepartmentId, status: 'Active' }).session(session),
        Staff.findOne({ _id: newDoctorId, status: 'Active', isDeleted: { $ne: true } }).session(session),
      ]);
      if (!department) {
        throw new AppError('NOT_FOUND', 'Department not found or inactive');
      }
      if (!doctor) {
        throw new AppError('NOT_FOUND', 'Doctor not found or inactive');
      }

      // Date validation against clinic timezone (Asia/Kolkata)
      const { dateObj: newDateObj, dateStr: newDateStr } = normalizeTargetDate(appointmentDate);
      const istNow = getClinicNowParts();
      if (newDateStr < istNow.dateStr) {
        throw new AppError('VALIDATION_003', 'Cannot reschedule appointments to past dates');
      }

      // Check slot availability (excluding the current appointment being rescheduled)
      const dayOfWeek = newDateObj.getUTCDay();
      const schedule = await appointmentRepository.findScheduleByDoctorAndDay(newDoctorId, newDepartmentId, dayOfWeek);
      const maxCapacity = schedule?.maxPatientsPerSlot || 1;

      const occupancy = await appointmentRepository.countSlotOccupancy(
        newDoctorId,
        newDateObj,
        startTime,
        { session, excludeAppointmentId: appointmentId }
      );

      if (occupancy >= maxCapacity) {
        throw new AppError('APPT_001', 'The selected new slot is already booked. Please choose another slot.');
      }

      // Preserve old appointment details for audit trail
      const rescheduledFrom = {
        appointmentDate: appointment.appointmentDate,
        startTime: appointment.startTime,
        endTime: appointment.endTime,
        changedBy: staffId,
        changedAt: new Date(),
        reason: reason || 'Patient requested reschedule',
      };

      const updated = await appointmentRepository.updateById(
        appointmentId,
        {
          appointmentDate: newDateObj,
          startTime,
          endTime,
          doctorId: newDoctorId,
          departmentId: newDepartmentId,
          status: 'SCHEDULED', // back to scheduled
          rescheduledFrom,
        },
        { session }
      );

      return updated;
    });
  }

  // ── 5. CANCEL APPOINTMENT ─────────────────────────────────────────────────

  async cancelAppointment(appointmentId, cancellationReason, staffId) {
    assertValidObjectId(appointmentId, 'appointment ID');

    return withTransaction(async (session) => {
      const appointment = await appointmentRepository.findById(appointmentId, { session });
      if (!appointment) {
        throw new AppError('NOT_FOUND', 'Appointment not found');
      }

      if (['COMPLETED', 'CANCELLED'].includes(appointment.status)) {
        throw new AppError('APPT_003', `Appointment is already ${appointment.status.toLowerCase()}`);
      }

      const updated = await appointmentRepository.updateById(
        appointmentId,
        {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledBy: staffId,
          cancellationReason: cancellationReason || 'Cancelled by user',
        },
        { session }
      );

      return updated;
    });
  }

  // ── 6. MARK MISSED ────────────────────────────────────────────────────────

  async markMissed(appointmentId, staffId) {
    assertValidObjectId(appointmentId, 'appointment ID');

    return withTransaction(async (session) => {
      const appointment = await appointmentRepository.findById(appointmentId, { session });
      if (!appointment) {
        throw new AppError('NOT_FOUND', 'Appointment not found');
      }

      if (appointment.status !== 'SCHEDULED') {
        throw new AppError('APPT_003', `Only SCHEDULED appointments can be marked as MISSED. Current status: ${appointment.status}`);
      }

      const updated = await appointmentRepository.updateById(
        appointmentId,
        {
          status: 'MISSED',
          missedAt: new Date(),
        },
        { session }
      );

      return updated;
    });
  }

  // ── 7. COMPLETE APPOINTMENT ───────────────────────────────────────────────

  async completeAppointment(appointmentId) {
    assertValidObjectId(appointmentId, 'appointment ID');

    return withTransaction(async (session) => {
      const appointment = await appointmentRepository.findById(appointmentId, { session });
      if (!appointment) return null;

      if (appointment.status !== 'CHECKED_IN') return appointment;

      return appointmentRepository.updateById(
        appointmentId,
        {
          status: 'COMPLETED',
          completedAt: new Date(),
        },
        { session }
      );
    });
  }

  // ── 8. QUERIES & LISTINGS ─────────────────────────────────────────────────

  async getAppointments(filters = {}, pagination = {}, securityScope = {}) {
    const sanitizedFilters = { ...filters };

    if (sanitizedFilters.departmentId && !mongoose.Types.ObjectId.isValid(String(sanitizedFilters.departmentId))) {
      throw new AppError('VALIDATION_002', 'Invalid department ID format');
    }
    if (sanitizedFilters.doctorId && !mongoose.Types.ObjectId.isValid(String(sanitizedFilters.doctorId))) {
      throw new AppError('VALIDATION_002', 'Invalid doctor ID format');
    }

    // Universal Identifier Support: Resolve MRN to ObjectId if needed
    if (sanitizedFilters.patientId && typeof sanitizedFilters.patientId === 'string' && !mongoose.Types.ObjectId.isValid(sanitizedFilters.patientId)) {
      const patientRepo = require('../patient/patient.repository');
      const foundPatient = await patientRepo.findByMrn(sanitizedFilters.patientId);
      if (foundPatient && foundPatient._id) {
        sanitizedFilters.patientId = foundPatient._id.toString();
      } else {
        // Patient doesn't exist for this MRN, return empty set rather than throwing a 422 CastError
        return {
          items: [],
          total: 0,
          page: pagination.page || 1,
          limit: pagination.limit || 20,
          pages: 0,
          summary: { total: 0, scheduled: 0, checkedIn: 0, completed: 0, cancelled: 0 },
        };
      }
    }

    const { QueryContext, QueryBuilder, AppointmentQueryConfig } = require('../../core/query');

    const queryContext = new QueryContext({
      filters: sanitizedFilters,
      page: pagination.page || 1,
      limit: pagination.limit || 20,
      sortBy: pagination.sortBy || sanitizedFilters.sortBy || 'appointmentDate',
      sortOrder: pagination.sortOrder || sanitizedFilters.sortOrder || 'asc',
      securityScope,
    });

    const compiled = QueryBuilder.compile(queryContext, AppointmentQueryConfig);

    // Handle single date convenience filter if passed as filters.date
    if (filters.date) {
      const targetDate = new Date(filters.date);
      if (!isNaN(targetDate.getTime())) {
        const startOfDay = new Date(targetDate);
        startOfDay.setUTCHours(0, 0, 0, 0);
        const endOfDay = new Date(targetDate);
        endOfDay.setUTCHours(23, 59, 59, 999);
        if (compiled.filter.$and) {
          compiled.filter.$and.push({ appointmentDate: { $gte: startOfDay, $lte: endOfDay } });
        } else if (Object.keys(compiled.filter).length > 0) {
          compiled.filter = { $and: [compiled.filter, { appointmentDate: { $gte: startOfDay, $lte: endOfDay } }] };
        } else {
          compiled.filter.appointmentDate = { $gte: startOfDay, $lte: endOfDay };
        }
      }
    }

    const [results, summary] = await Promise.all([
      appointmentRepository.findAll(compiled.filter, compiled.pagination, compiled.sort),
      appointmentRepository.getDashboardSummary(compiled.filter.appointmentDate ? { appointmentDate: compiled.filter.appointmentDate } : {}),
    ]);

    return {
      ...results,
      summary,
    };
  }

  async getAppointmentById(id) {
    assertValidObjectId(id, 'appointment ID');
    const appointment = await appointmentRepository.findById(id);
    if (!appointment) {
      throw new AppError('NOT_FOUND', 'Appointment not found');
    }
    return appointment;
  }

  async getDoctorScheduleAppointments(doctorId, dateStr) {
    assertValidObjectId(doctorId, 'doctor ID');
    const targetDate = dateStr ? normalizeTargetDate(dateStr).dateObj : normalizeTargetDate(getClinicNowParts().dateStr).dateObj;
    const startOfDay = new Date(targetDate);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date(targetDate);
    endOfDay.setUTCHours(23, 59, 59, 999);

    const query = {
      doctorId,
      appointmentDate: { $gte: startOfDay, $lte: endOfDay },
    };

    return appointmentRepository.findAll(query, { limit: 100 }, { startTime: 1 });
  }

  // ── 9. DOCTOR SCHEDULE CONFIGURATION (ADMIN) ──────────────────────────────

  async createDoctorSchedule(data, staffId) {
    const { doctorId, departmentId, dayOfWeek } = data;
    assertValidObjectId(doctorId, 'doctor ID');
    assertValidObjectId(departmentId, 'department ID');

    const existing = await appointmentRepository.findScheduleByDoctorAndDay(doctorId, departmentId, dayOfWeek);
    if (existing) {
      // Update existing schedule instead of throwing error
      return appointmentRepository.updateSchedule(existing._id, data);
    }

    return appointmentRepository.createSchedule(data);
  }

  async getDoctorSchedules(doctorId) {
    assertValidObjectId(doctorId, 'doctor ID');
    return appointmentRepository.findSchedulesByDoctor(doctorId);
  }

  async updateDoctorSchedule(scheduleId, data, staffId) {
    assertValidObjectId(scheduleId, 'schedule ID');
    const schedule = await appointmentRepository.findScheduleById(scheduleId);
    if (!schedule) {
      throw new AppError('NOT_FOUND', 'Schedule not found');
    }
    return appointmentRepository.updateSchedule(scheduleId, data);
  }

  async listAllSchedules(filter = {}) {
    return appointmentRepository.listAllSchedules(filter);
  }

  // ── 10. DOCTOR DIRECTORY BY DEPARTMENT ───────────────────────────────────

  async getDoctorsByDepartment(departmentId) {
    const doctorRoles = await Role.find({ name: { $in: ['Doctor', 'Surgeon'] } }).select('_id').lean();
    if (!doctorRoles || doctorRoles.length === 0) return [];

    const filter = {
      roleId: { $in: doctorRoles.map((r) => r._id) },
      status: 'Active',
      isDeleted: { $ne: true },
    };

    if (departmentId !== undefined && departmentId !== null && String(departmentId).trim() !== '') {
      const cleanDeptId = String(departmentId).trim();
      assertValidObjectId(cleanDeptId, 'department ID');
      filter.departmentId = cleanDeptId;
    }

    const doctors = await Staff.find(filter)
      .populate('departmentId', 'name code')
      .select('fullName employeeId position primarySpecialization consultingFee followUpFee departmentId')
      .sort({ fullName: 1 })
      .lean();

    return doctors.map((doc) => ({
      ...doc,
      _id: String(doc._id),
      departmentId:
        doc.departmentId && typeof doc.departmentId === 'object'
          ? {
              ...doc.departmentId,
              _id: doc.departmentId._id ? String(doc.departmentId._id) : doc.departmentId._id,
            }
          : doc.departmentId
            ? String(doc.departmentId)
            : null,
    }));
  }
}

module.exports = new AppointmentService();
