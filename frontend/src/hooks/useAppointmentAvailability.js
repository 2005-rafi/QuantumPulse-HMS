import { useState, useEffect, useCallback, useRef } from 'react';
import { appointmentAPI } from '../services/appointmentAPI';
import { extractEntityId } from '../utils/patientFormatters';

const isValidObjectIdHex = (val) => typeof val === 'string' && /^[0-9a-fA-F]{24}$/.test(val);

/**
 * useAppointmentAvailability — loads available slots for a given doctor & date.
 */
export const useAppointmentAvailability = (doctorId, departmentId, date) => {
  const [slots, setSlots] = useState([]);
  const [schedule, setSchedule] = useState(null);
  const [hasConfiguredSchedule, setHasConfiguredSchedule] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const requestIdRef = useRef(0);

  const cleanDoctorId = extractEntityId(doctorId);
  const cleanDepartmentId = extractEntityId(departmentId);

  const fetchAvailability = useCallback(async () => {
    const requestId = ++requestIdRef.current;

    if (!cleanDoctorId || !isValidObjectIdHex(cleanDoctorId) || !date) {
      setSlots([]);
      setSchedule(null);
      setHasConfiguredSchedule(true);
      setError(null);
      setLoading(false);
      return;
    }

    try {
      setLoading(true);
      setError(null);

      const params = { doctorId: cleanDoctorId, date };
      if (cleanDepartmentId && isValidObjectIdHex(cleanDepartmentId)) {
        params.departmentId = cleanDepartmentId;
      }

      const res = await appointmentAPI.getAvailability(params);
      if (requestId !== requestIdRef.current) return;

      const data = res.data?.data || res.data || {};
      setSlots(Array.isArray(data.slots) ? data.slots : []);
      setSchedule(data.schedule || null);
      setHasConfiguredSchedule(data.hasConfiguredSchedule !== false);
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      console.error('Failed to load doctor slot availability:', err);
      setError(err.response?.data?.message || 'Unable to check slot availability');
      setSlots([]);
      setSchedule(null);
      setHasConfiguredSchedule(true);
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [cleanDoctorId, cleanDepartmentId, date]);

  useEffect(() => {
    fetchAvailability();
    return () => {
      requestIdRef.current += 1;
    };
  }, [fetchAvailability]);

  return {
    slots,
    schedule,
    hasConfiguredSchedule,
    loading,
    error,
    refreshSlots: fetchAvailability,
  };
};

export default useAppointmentAvailability;
