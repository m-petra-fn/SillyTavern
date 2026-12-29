import { t } from './i18n.js';
import { Popup, POPUP_TYPE } from './popup.js';

export const DEFAULT_ASPECT_RATIO_TOLERANCE = 0.02;

/**
 * Target aspect ratios (width / height) for message image slots.
 * @type {Record<string, number>}
 */
export const MESSAGE_IMAGE_ASPECT_RATIOS = {
    force_avatar: 1,
    secondImage: 1,
    thirdImage: 1,
    fourthImage: 1,
    portraitImage: 8 / 17,
};

/**
 * Loads an image data URL and resolves its natural dimensions.
 * @param {string} dataUrl
 * @returns {Promise<{ width: number, height: number }>}
 */
export function getImageDimensions(dataUrl) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
        img.onerror = () => reject(new Error('Failed to load the image.'));
        img.src = dataUrl;
    });
}

/**
 * Checks whether an image's aspect ratio matches the target ratio within a relative tolerance.
 * @param {number} width
 * @param {number} height
 * @param {number} targetRatio
 * @param {number} [tolerance=DEFAULT_ASPECT_RATIO_TOLERANCE]
 * @returns {boolean}
 */
export function doesAspectRatioMatch(width, height, targetRatio, tolerance = DEFAULT_ASPECT_RATIO_TOLERANCE) {
    if (!width || !height || !targetRatio) {
        return false;
    }
    const actualRatio = width / height;
    return Math.abs(actualRatio - targetRatio) / targetRatio <= tolerance;
}

/**
 * Opens the crop popup if the image's aspect ratio does not match the slot's target ratio.
 * Returns null if the user cancels the crop popup.
 * @param {string} dataUrl
 * @param {string} imageSource
 * @param {object} [options]
 * @param {number} [options.tolerance=DEFAULT_ASPECT_RATIO_TOLERANCE]
 * @returns {Promise<{ dataUrl: string, cropped: boolean } | null>}
 */
export async function cropImageIfNeeded(dataUrl, imageSource, { tolerance = DEFAULT_ASPECT_RATIO_TOLERANCE } = {}) {
    const targetRatio = MESSAGE_IMAGE_ASPECT_RATIOS[imageSource];
    if (!targetRatio) {
        return { dataUrl, cropped: false };
    }

    const { width, height } = await getImageDimensions(dataUrl);
    if (doesAspectRatioMatch(width, height, targetRatio, tolerance)) {
        return { dataUrl, cropped: false };
    }

    const title = imageSource === 'portraitImage'
        ? t`Set the crop position of the portrait image`
        : imageSource === 'force_avatar'
            ? t`Set the crop position of the avatar image`
            : t`Set the crop position of the image`;

    const dlg = new Popup(title, POPUP_TYPE.CROP, '', {
        cropAspect: targetRatio,
        cropImage: dataUrl,
        customButtons: [
            {
                text: t`Center crop`,
                action: () => {
                    $(dlg.cropImage).data('cropper')?.reset();
                },
            },
        ],
    });
    const croppedImage = await dlg.show();

    if (!croppedImage) {
        return null;
    }

    return { dataUrl: String(croppedImage), cropped: true };
}
