
import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'tukaka:isPublic';

/**
 * Marks endpoints that do not require the session token (e.g. /health).
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
