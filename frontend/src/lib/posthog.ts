import posthog from 'posthog-js';
import type { User } from '../types';

const POSTHOG_TOKEN =
  import.meta.env.VITE_POSTHOG_PROJECT_TOKEN || 'phc_pYsQypTuFFJZ8XhotFjErYPaLRJQ2QWLgtrbCEgyDigw';
const POSTHOG_HOST =
  (import.meta.env.VITE_POSTHOG_HOST || 'https://eu.i.posthog.com').replace(/\/$/, '');

let initialized = false;

export function initPostHog() {
  if (initialized || typeof window === 'undefined' || !POSTHOG_TOKEN) return;
  initialized = true;
  posthog.init(POSTHOG_TOKEN, {
    api_host: POSTHOG_HOST,
    person_profiles: 'identified_only',
    capture_pageview: true,
    capture_pageleave: true,
    capture_exceptions: true,
    autocapture: true,
  });
}

initPostHog();

export function identifyPostHogUser(user: Partial<User> | null | undefined) {
  if (!initialized || !user?.id) return;
  try {
    posthog.identify(`user_${user.id}`, {
      user_id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      company_name: user.company_name,
    });
  } catch (_) {}
}

export function resetPostHogUser() {
  if (!initialized) return;
  try {
    posthog.reset();
  } catch (_) {}
}

export function trackEvent(event: string, properties?: Record<string, any>) {
  if (!initialized) return;
  try {
    posthog.capture(event, properties);
  } catch (_) {}
}

export function captureFrontendError(error: unknown, context?: Record<string, any>) {
  if (!initialized) return;
  try {
    const errObj =
      error instanceof Error
        ? error
        : new Error(typeof error === 'string' ? error : 'Unknown frontend error');
    posthog.captureException(errObj, context);
  } catch (_) {}
}

export { posthog };
