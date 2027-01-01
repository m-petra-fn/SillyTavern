// Move chat functions here from script.js (eventually)

import { Popper, css, DOMPurify } from '../lib.js';
import {
    addCopyToCodeBlocks,
    appendMediaToMessage,
    characters,
    chat,
    eventSource,
    event_types,
    getCurrentChatId,
    getRequestHeaders,
    name2,
    reloadCurrentChat,
    saveSettingsDebounced,
    this_chid,
    saveChatConditional,
    chat_metadata,
    neutralCharacterName,
    updateChatMetadata,
    system_message_types,
    converter,
    substituteParams,
    getSystemMessageByType,
    printMessages,
    clearChat,
    refreshSwipeButtons,
    getMediaIndex,
    getMediaDisplay,
    chatElement,
    updateMessageBlock,
} from '../script.js';
import { selected_group } from './group-chats.js';
import { appendCropTimestamp, cropImageIfNeeded, recropImageUrl } from './image-cropper.js';
import { power_user } from './power-user.js';
import {
    extractTextFromHTML,
    extractTextFromMarkdown,
    extractTextFromPDF,
    extractTextFromEpub,
    getBase64Async,
    getStringHash,
    humanFileSize,
    saveBase64AsFile,
    extractTextFromOffice,
    download,
    getFileText,
    getFileExtension,
    convertTextToBase64,
    isSameFile,
    clamp,
    getSanitizedFilename,
    createThumbnail,
} from './utils.js';
import { extension_settings, renderExtensionTemplateAsync, saveMetadataDebounced } from './extensions.js';
import { POPUP_RESULT, POPUP_TYPE, Popup, callGenericPopup } from './popup.js';
import { ScraperManager } from './scrapers.js';
import { DragAndDropHandler } from './dragdrop.js';
import { renderTemplateAsync } from './templates.js';
import { t } from './i18n.js';
import { humanizedDateTime } from './RossAscends-mods.js';
import { accountStorage } from './util/AccountStorage.js';
import { MEDIA_DISPLAY, MEDIA_SOURCE, MEDIA_TYPE, SCROLL_BEHAVIOR, SWIPE_DIRECTION } from './constants.js';

/**
 * @typedef {Object} FileAttachment
 * @property {string} url File URL
 * @property {number} size File size
 * @property {string} name File name
 * @property {number} created Timestamp
 * @property {string} [text] File text
 */

/**
 * @typedef {function} ConverterFunction
 * @param {File} file File object
 * @returns {Promise<string>} Converted file text
 */

const fileSizeLimit = 1024 * 1024 * 350; // 350 MB
const ATTACHMENT_SOURCE = {
    GLOBAL: 'global',
    CHARACTER: 'character',
    CHAT: 'chat',
};

/**
 * @type {Record<string, ConverterFunction>} File converters
 */
const converters = {
    'application/pdf': extractTextFromPDF,
    'text/html': extractTextFromHTML,
    'text/markdown': extractTextFromMarkdown,
    'application/epub+zip': extractTextFromEpub,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': extractTextFromOffice,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': extractTextFromOffice,
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': extractTextFromOffice,
    'application/vnd.oasis.opendocument.text': extractTextFromOffice,
    'application/vnd.oasis.opendocument.presentation': extractTextFromOffice,
    'application/vnd.oasis.opendocument.spreadsheet': extractTextFromOffice,
};

/**
 * Finds a matching key in the converters object.
 * @param {string} type MIME type
 * @returns {string} Matching key
 */
function findConverterKey(type) {
    return Object.keys(converters).find((key) => {
        // Match exact type
        if (type === key) {
            return true;
        }

        // Match wildcards
        if (key.endsWith('*')) {
            return type.startsWith(key.substring(0, key.length - 1));
        }

        return false;
    });
}

/**
 * Determines if the file type has a converter function.
 * @param {string} type MIME type
 * @returns {boolean} True if the file type is convertible, false otherwise.
 */
function isConvertible(type) {
    return Boolean(findConverterKey(type));
}

/**
 * Gets the converter function for a file type.
 * @param {string} type MIME type
 * @returns {ConverterFunction} Converter function
 */
function getConverter(type) {
    const key = findConverterKey(type);
    return key && converters[key];
}

/**
 * Mark a range of messages as hidden ("is_system") or not.
 * @param {number} start Starting message ID
 * @param {number} end Ending message ID (inclusive)
 * @param {boolean} unhide If true, unhide the messages instead.
 * @param {string} nameFitler Optional name filter
 * @returns {Promise<void>}
 */
export async function hideChatMessageRange(start, end, unhide, nameFitler = null) {
    if (isNaN(start)) return;
    if (!end) end = start;
    const hide = !unhide;

    for (let messageId = start; messageId <= end; messageId++) {
        const message = chat[messageId];
        if (!message) continue;
        if (nameFitler && message.name !== nameFitler) continue;

        message.is_system = hide;

        // Also toggle "hidden" state for all visible messages
        const messageBlock = $(`.mes[mesid="${messageId}"]`);
        if (!messageBlock.length) continue;
        messageBlock.attr('is_system', String(hide));
    }

    // Reload swipes. Useful when a last message is hidden.
    refreshSwipeButtons();

    await saveChatConditional();
}

/**
 * Mark message as hidden (system message).
 * @deprecated Use hideChatMessageRange.
 * @param {number} messageId Message ID
 * @param {JQuery<Element>} _messageBlock Unused
 * @returns {Promise<void>}
 */
export async function hideChatMessage(messageId, _messageBlock) {
    return hideChatMessageRange(messageId, messageId, false);
}

/**
 * Mark message as visible (non-system message).
 * @deprecated Use hideChatMessageRange.
 * @param {number} messageId Message ID
 * @param {JQuery<Element>} _messageBlock Unused
 * @returns {Promise<void>}
 */
export async function unhideChatMessage(messageId, _messageBlock) {
    return hideChatMessageRange(messageId, messageId, true);
}

/**
 * Adds a file attachment to the message.
 * @param {ChatMessage} message Message object
 * @returns {Promise<void>} A promise that resolves when file is uploaded.
 */
export async function populateFileAttachment(message, inputId = 'file_form_input') {
    try {
        if (!message) return;
        if (!message.extra || typeof message.extra !== 'object') message.extra = {};
        const fileInput = document.getElementById(inputId);
        if (!(fileInput instanceof HTMLInputElement)) return;

        for (const file of fileInput.files) {
            const slug = getStringHash(file.name);
            const fileNamePrefix = `${Date.now()}_${slug}`;
            const fileBase64 = await getBase64Async(file);
            let base64Data = fileBase64.split(',')[1];
            const extension = getFileExtension(file);

            const mediaType = MEDIA_TYPE.getFromMime(file.type);
            if (mediaType) {
                const imageUrl = await saveBase64AsFile(base64Data, name2, fileNamePrefix, extension);
                if (!Array.isArray(message.extra.media)) {
                    message.extra.media = [];
                }
                /** @type {MediaAttachment} */
                const mediaAttachment = {
                    url: imageUrl,
                    type: mediaType,
                    title: file.name,
                    source: MEDIA_SOURCE.UPLOAD,
                };
                message.extra.media.push(mediaAttachment);
                message.extra.media_index = message.extra.media.length - 1;
                message.extra.inline_image = true;
            } else {
                const uniqueFileName = `${fileNamePrefix}.txt`;

                if (isConvertible(file.type)) {
                    try {
                        const converter = getConverter(file.type);
                        const fileText = await converter(file);
                        base64Data = convertTextToBase64(fileText);
                    } catch (error) {
                        toastr.error(String(error), t`Could not convert file`);
                        console.error('Could not convert file', error);
                    }
                }

                const fileUrl = await uploadFileAttachment(uniqueFileName, base64Data);

                if (!fileUrl) {
                    continue;
                }

                if (!Array.isArray(message.extra.files)) {
                    message.extra.files = [];
                }

                message.extra.files.push({
                    url: fileUrl,
                    size: file.size,
                    name: file.name,
                    created: Date.now(),
                });
            }
        }
    } catch (error) {
        console.error('Could not upload file', error);
        toastr.error(t`Either the file is corrupted or its format is not supported.`, t`Could not upload the file`);
    } finally {
        $('#file_form').trigger('reset');
    }
}

/**
 * Uploads file to the server.
 * @param {string} fileName
 * @param {string} base64Data
 * @returns {Promise<string>} File URL
 */
export async function uploadFileAttachment(fileName, base64Data) {
    try {
        const result = await fetch('/api/files/upload', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                name: fileName,
                data: base64Data,
            }),
        });

        if (!result.ok) {
            const error = await result.text();
            throw new Error(error);
        }

        const responseData = await result.json();
        return responseData.path;
    } catch (error) {
        toastr.error(String(error), t`Could not upload file`);
        console.error('Could not upload file', error);
    }
}

/**
 * Downloads file from the server.
 * @param {string} url File URL
 * @returns {Promise<string>} File text
 */
export async function getFileAttachment(url) {
    try {
        const result = await fetch(url, {
            method: 'GET',
            cache: 'force-cache',
            headers: getRequestHeaders(),
        });

        if (!result.ok) {
            const error = await result.text();
            throw new Error(error);
        }

        const text = await result.text();
        return text;
    } catch (error) {
        toastr.error(String(error?.message ?? error), t`Could not download file`);
        console.error('Could not download file', error);
    }
}

/**
 * Validates file to make sure it is not binary or not image.
 * @param {File} file File object
 * @returns {Promise<boolean>} True if file is valid, false otherwise.
 */
async function validateFile(file) {
    const fileText = await file.text();
    const isMedia = file.type.startsWith('image/') || file.type.startsWith('video/') || file.type.startsWith('audio/');
    const isBinary = /^[\x00-\x08\x0E-\x1F\x7F-\xFF]*$/.test(fileText);

    if (!isMedia && file.size > fileSizeLimit) {
        toastr.error(t`File is too big. Maximum size is ${humanFileSize(fileSizeLimit)}.`);
        return false;
    }

    // If file is binary
    if (isBinary && !isMedia && !isConvertible(file.type)) {
        toastr.error(t`Binary files are not supported. Select a text file or image.`);
        return false;
    }

    return true;
}

export function hasPendingFileAttachment() {
    const fileInput = document.getElementById('file_form_input');
    if (!(fileInput instanceof HTMLInputElement)) return false;
    return fileInput.files.length > 0;
}

/**
 * Gets the files waiting in the send form to be attached to the next message.
 * @returns {File[]} Pending files, in the order they were attached
 */
export function getPendingFileAttachments() {
    const fileInput = document.getElementById('file_form_input');
    if (!(fileInput instanceof HTMLInputElement)) return [];
    return Array.from(fileInput.files);
}

/**
 * Adds files to the send form, to be attached to the next message, the same way as
 * choosing, pasting or dropping them. Files already pending are kept; duplicates are skipped.
 * If any file is not supported, the user is told and the pending files are cleared.
 * @param {File[]} files Files to attach
 * @returns {Promise<void>}
 */
export async function attachFiles(files) {
    const fileInput = document.getElementById('file_form_input');
    if (!(fileInput instanceof HTMLInputElement)) return;

    // Workaround for Firefox: Use a DataTransfer object to indirectly set fileInput.files
    const dataTransfer = new DataTransfer();
    for (const file of fileInput.files) {
        dataTransfer.items.add(file);
    }

    // Preserve existing non-duplicate files in the input
    for (const file of files) {
        if (!Array.from(dataTransfer.files).some(f => isSameFile(f, file))) {
            dataTransfer.items.add(file);
        }
    }

    fileInput.files = dataTransfer.files;
    await onFileAttach(fileInput.files);
}

/**
 * Removes all files waiting in the send form.
 */
export function clearPendingFileAttachments() {
    $('#file_form').trigger('reset');
}

/**
 * Displays file information in the message sending form.
 * @param {FileList} fileList File object
 * @returns {Promise<void>}
 */
async function onFileAttach(fileList) {
    if (!fileList || fileList.length === 0) return;

    for (const file of fileList) {
        const isValid = await validateFile(file);

        // If file is binary
        if (!isValid) {
            toastr.warning(t`File ${file.name} is not supported.`);
            $('#file_form').trigger('reset');
            return;
        }
    }

    const name = fileList.length === 1 ? fileList[0].name : t`${fileList.length} files selected`;
    const size = [...fileList].reduce((acc, file) => acc + file.size, 0);
    const title = [...fileList].map(x => x.name).join('\n');
    $('#file_form .file_name').text(name).attr('title', title);
    $('#file_form .file_size').text(humanFileSize(size)).attr('title', size);
    $('#file_form').removeClass('displayNone');

    // Reset form on chat change (if not on a welcome screen)
    const currentChatId = getCurrentChatId();
    if (currentChatId) {
        eventSource.once(event_types.CHAT_CHANGED, () => {
            $('#file_form').trigger('reset');
        });
    }
}

/**
 * Deletes file from a message.
 * @param {JQuery<HTMLElement>} messageBlock Message block element
 * @param {number} messageId Message ID
 * @param {number} fileIndex File index
 */
async function deleteMessageFile(messageBlock, messageId, fileIndex) {
    if (isNaN(messageId) || isNaN(fileIndex)) {
        console.warn('Invalid message ID or file index');
        return;
    }

    const confirm = await callGenericPopup('Are you sure you want to delete this file?', POPUP_TYPE.CONFIRM);

    if (confirm !== POPUP_RESULT.AFFIRMATIVE) {
        console.debug('Delete file cancelled');
        return;
    }

    const message = chat[messageId];

    if (!Array.isArray(message?.extra?.files)) {
        console.debug('Message has no files');
        return;
    }

    if (fileIndex < 0 || fileIndex >= message.extra.files.length) {
        console.warn('Invalid file index for message');
        return;
    }

    const url = message.extra.files[fileIndex]?.url;
    message.extra.files.splice(fileIndex, 1);

    await saveChatConditional();
    await deleteFileFromServer(url);

    appendMediaToMessage(message, messageBlock, SCROLL_BEHAVIOR.KEEP);
}

/**
 * Opens file from message in a modal.
 * @param {number} messageId Message ID
 * @param {number} fileIndex File index
 */
async function viewMessageFile(messageId, fileIndex) {
    if (isNaN(messageId) || isNaN(fileIndex)) {
        console.warn('Invalid message ID or file index');
        return;
    }

    const message = chat[messageId];

    if (!Array.isArray(message?.extra?.files)) {
        console.debug('Message has no files');
        return;
    }

    if (fileIndex < 0 || fileIndex >= message.extra.files.length) {
        console.warn('Invalid file index for message');
        return;
    }

    const messageFile = message.extra.files[fileIndex];

    if (!messageFile) {
        console.debug('Message has no file or it is empty');
        return;
    }

    await openFilePopup(messageFile);
}

/**
 * Inserts a file embed into the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
function embedMessageFile(messageId, messageBlock) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    $('#embed_file_input')
        .off('change')
        .on('change', parseAndUploadEmbed)
        .trigger('click');

    async function parseAndUploadEmbed(/** @type {JQuery.ChangeEvent} */ e) {
        if (!(e.target instanceof HTMLInputElement)) return;
        if (!e.target.files.length) return;

        for (const file of e.target.files) {
            const isValid = await validateFile(file);

            if (!isValid) {
                toastr.warning(t`File ${file.name} is not supported.`);
                $('#file_form').trigger('reset');
                return;
            }
        }

        await populateFileAttachment(message, 'embed_file_input');
        await eventSource.emit(event_types.MESSAGE_FILE_EMBEDDED, messageId);
        appendMediaToMessage(message, messageBlock, SCROLL_BEHAVIOR.KEEP);
        await saveChatConditional();
    }
}

/**
 * Override avatar of the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function overrideMessageAvatar(messageId, messageBlock) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    $('#embed_file_input')
        .off('change')
        .on('change', parseAndUploadEmbed)
        .trigger('click');

    async function parseAndUploadEmbed(e) {
        const file = e.target.files[0];
        if (!file) return;

        const isValid = await validateFile(file);

        if (!isValid) {
            $('#file_form').trigger('reset');
            return;
        }

        console.log('Uploading second image for message', message, file);
        const sanitizedFileName = await getSanitizedFilename(file.name);
        console.log('Sanitized file name:', sanitizedFileName);

        const uploaded = await uploadImage(message, 'force_avatar', 'embed_file_input', true, { fileName: sanitizedFileName });
        if (uploaded) {
            await updateMessageImages(messageId, message, messageBlock, [1]);
        }
    }
}

/**
 * Changes title of the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function changeMessageTitle(messageId, messageBlock) {
    const message = chat[messageId];
    let changeAll = false;

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    const popupResult = await Popup.show.input(
        t`Change message title.`,
        t`<p>Input the text of the title for the message.</p>`,
        message.name || '',
        {
            okButton: 'OK', cancelButton: true, customButtons: [
                {
                    text: t`Change all titles`,
                    result: POPUP_RESULT.AFFIRMATIVE,
                    appendAtEnd: true,
                    action: () => {
                        changeAll = true;
                    }
                }
            ]
        },
    );

    if (popupResult && popupResult.trim() !== message.name) {
        const newTitle = popupResult.trim();
        message.name = newTitle;

        if (changeAll) {
            for (let index = 0; index < chat.length; index++) {
                const msg = chat[index];
                if (msg !== message) {
                    msg.name = newTitle;
                    $(`.mes`).attr('mesid', index).find('.ch_name .name_text').text(newTitle);
                }
            }
        } else {
            messageBlock.find('.ch_name .name_text').text(newTitle);
        }
    }

}

/**
 * Reverse span titles with content of span.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @param {boolean} changeAll
 * @returns {Promise<void>}
 */
async function reverseTranslationTags(messageId, messageBlock, changeAll) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    reverseTranslationTagsOfMessage(message, messageId);

    if (changeAll) {
        for (let index = 0; index < chat.length; index++) {
            const msg = chat[index];
            if (msg !== message) {
                reverseTranslationTagsOfMessage(msg, index);
            }
        }
       
    }

}

function reverseTranslationTagsOfMessage(message, messageId) {
    message.mes = message.mes.replace(/<span\b[^>]*title="([^"]+)"[^>]*>(.*?)<\/span>/gi, (match, title, content) => {
        // remove curly quotes and normal quotes beforehand
        title = title.replace(/["“”]/g, '');
        content = content.replace(/["“”]/g, '');
        return `<span title="${content}">“${title}”</span>`;
    });
    updateChat(message, messageId);
}

/**
 * Changes quotes of the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function changeMessageQuotes(messageId, messageBlock) {
    const message = chat[messageId];
    let changeAll = false;

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    const popupResult = await Popup.show.confirm(
        t`Change message quotes.`,
        t`<p>Choose the type of quote operation to perform.</p>`,
        {
            okButton: 'Single', cancelButton: true, customButtons: [
                {
                    text: 'All curly',
                    result: POPUP_RESULT.AFFIRMATIVE,
                    action: () => {
                        changeAll = true;
                    }
                }
            ]
        },
    );
    
    
    if (popupResult) {
        console.log('Changing quotes of message', messageId, changeAll);
        if (changeAll) {
            $('.mes').each(function () {
                const messageId = parseInt($(this).attr('mesid'));
                const loopedMessage = chat[messageId]
                changeQuotesOfMessage(loopedMessage, messageId);
            });
        } else {
            changeQuotesOfMessage(message, messageId);
        }
    }

}

function isValidMessageId(messageId) {
    return ![null, undefined, NaN].includes(messageId) && !!chat[messageId];
}

function changeQuotesOfMessage(message, messageId) {
    if (!message || !isValidMessageId(messageId)) {
        return;
    }
    
    const currentText = message.mes;
    console.log('Changing quotes of message to curly', currentText);

    // 1. Normalize the current text by moving quotes outside of span tags
    const normalizedCurrentText = currentText
        // Matches quotes directly BEFORE an opening span tag and swaps their position
        .replace(/([\"'“”‘’]+)(<span\b[^>]*>)/gi, '$2$1')
        // Matches quotes directly AFTER a closing span tag and swaps their position
        .replace(/(<\/span>)([\"'“”‘’]+)/gi, '$2$1');

    console.log('Normalized current text', normalizedCurrentText);

    // 2. Apply smartquotes to the normalized text
    const curliedText = smartquotes(normalizedCurrentText);
    console.log('Changed quotes of message to curly', curliedText);

    // 3. Normalize the curlied text by replacing curly quotes inside span tags with straight quotes
    const normalizedCurliedText = curliedText.replace(/(<span\b[^>]*>)/gi, (match) => {
        return match.replace(/[“”]/g, '"');
    });
    
    console.log('Normalized curlied text', normalizedCurliedText);

    // 4. Update the message content and message object with the normalized curlied text
    message.mes = normalizedCurliedText;
    updateChat(message, messageId);

}

async function updateChat(message, messageId) {
    if (message && isValidMessageId(messageId)) {
        console.log('Updating chat message', messageId);
        updateMessageBlock(messageId, message, { rerenderMessage: true });
        await saveChatConditional();
    }
}

/**
 * Removes the second image from the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {void}
 */
async function removeSecondImage(messageId, messageBlock) {
    await removeSquareImage(messageId, messageBlock, 2);
}

/**
 * Assigns a portrait image to the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function assignPortraitImage(messageId, messageBlock) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    $('#embed_file_input')
        .off('change')
        .on('change', parseAndUploadPortraitImage)
        .trigger('click');

    async function parseAndUploadPortraitImage(e) {
        const file = e.target.files[0];
        if (!file) return;

        const isValid = await validateFile(file);

        if (!isValid) {
            $('#file_form').trigger('reset');
            return;
        }

        console.log('Uploading third image for message', message, file);
        const sanitizedFileName = await getSanitizedFilename(file.name);
        console.log('Sanitized file name:', sanitizedFileName);

        const uploaded = await uploadImage(message, 'portraitImage', 'embed_file_input', false, { fileName: sanitizedFileName });
        if (uploaded) {
            clearSquareImages(message, messageBlock);
            await updateMessageImages(messageId, message, messageBlock, [3]);
        }
    }
}

/**
 * Adds or edits the second, third, or fourth square image of the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @param {2|4|5} imageType
 * @returns {Promise<void>}
 */
async function assignSquareImage(messageId, messageBlock, imageType) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    $('#embed_file_input')
        .off('change')
        .on('change', parseAndUploadSquareImage)
        .trigger('click');

    async function parseAndUploadSquareImage(e) {
        const file = e.target.files[0];
        if (!file) return;

        const isValid = await validateFile(file);

        if (!isValid) {
            $('#file_form').trigger('reset');
            return;
        }

        const imageSources = { 2: 'secondImage', 4: 'thirdImage', 5: 'fourthImage' };
        const imageSource = imageSources[imageType];
        if (!imageSource) return;
        console.log(`Uploading ${imageSource} for message`, message, file);
        const sanitizedFileName = await getSanitizedFilename(file.name);
        console.log('Sanitized file name:', sanitizedFileName);

        const uploaded = await uploadImage(message, imageSource, 'embed_file_input', true, { fileName: sanitizedFileName });
        if (uploaded) {
            if (imageType === 2 || imageType === 5) {
                clearPortraitImage(message, messageBlock);
            }
            await updateMessageImages(messageId, message, messageBlock, [imageType]);
        }
    }
}

/**
 * Removes the portrait image from the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {void}
 */
async function removePortraitImage(messageId, messageBlock) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    delete message.portraitImage;
    $(messageBlock).find('.portraitImage').attr('src', '');
    $(messageBlock).find('.portrait').css('display', 'none');
    $(messageBlock).find('.mesExtraImagesWrapper .imageDivider').css('display', 'none');
    await updateMessageImages(messageId, message, messageBlock);
}

/**
 * Removes the second, third, or fourth square image from the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @param {2|4|5} imageType
 * @returns {Promise<void>}
 */
async function removeSquareImage(messageId, messageBlock, imageType) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    const targets = {
        2: { source: 'secondImage', image: '.secondAvatarImage', container: '.secondAvatarDiv' },
        4: { source: 'thirdImage', image: '.thirdAvatarImage', container: '.thirdAvatar' },
        5: { source: 'fourthImage', image: '.fourthAvatarImage', container: '.fourthAvatar' },
    };
    const target = targets[imageType];
    if (!target) return;

    delete message[target.source];
    $(messageBlock).find(target.image).attr('src', '');
    $(messageBlock).find(target.container).css('display', 'none');
    if (imageType === 4) {
        $(messageBlock).find('.mesAvatarWrapper .imageDivider').css('display', 'none');
    } else {
        $(messageBlock).find('.mesExtraImagesWrapper .imageDivider').css('display', message.secondImage || message.fourthImage ? 'block' : 'none');
    }
    await updateMessageImages(messageId, message, messageBlock);
}

/**
 * Removes the portrait image when switching to square images.
 * @param {ChatMessage} message
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {void}
 */
function clearPortraitImage(message, messageBlock) {
    delete message.portraitImage;
    $(messageBlock).find('.portraitImage').attr('src', '');
    $(messageBlock).find('.portrait').css('display', 'none');
}

/**
 * Removes second and fourth images when switching to a portrait image.
 * @param {ChatMessage} message
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {void}
 */
function clearSquareImages(message, messageBlock) {
    delete message.secondImage;
    delete message.fourthImage;
    $(messageBlock).find('.secondAvatarImage, .fourthAvatarImage').attr('src', '');
    $(messageBlock).find('.secondAvatarDiv, .fourthAvatar').css('display', 'none');
    $(messageBlock).find('.mesExtraImagesWrapper .imageDivider').css('display', 'none');
}

/**
 * Flips the primary and third (left-column) images of the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function flipMessageImages(messageId, messageBlock) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    swapImageSlots(message, messageBlock, 1, 3);
    await updateMessageImages(messageId, message, messageBlock);
}

/**
 * Flips the second and fourth (right-column) images of the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function flipSquareImages(messageId, messageBlock) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    swapImageSlots(message, messageBlock, 2, 4);

    await updateMessageImages(messageId, message, messageBlock);
}

/**
 * Toggles horizontal or vertical mirroring for an image slot.
 * @param {ChatMessage} message
 * @param {JQuery<HTMLElement>} messageBlock
 * @param {1|2|3|4|5} imageType
 * @param {'horizontal'|'vertical'} direction
 * @returns {void}
 */
function mirrorImage(message, messageBlock, imageType, direction) {
    const imageSources = ['force_avatar', 'secondImage', 'portraitImage', 'thirdImage', 'fourthImage'];
    const imageSource = imageSources[imageType - 1];
    if (!imageSource || (imageType !== 1 && !message[imageSource])) {
        return;
    }

    message.imageMirrors = message.imageMirrors || {};
    message.imageMirrors[imageSource] = message.imageMirrors[imageSource] || {};
    const mirrorState = message.imageMirrors[imageSource];
    mirrorState[direction] = !mirrorState[direction];
    applyImageToDivs(message, messageBlock, imageType);
}

/**
 * Opens the mirror actions for images currently assigned to the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function openImageMirroring(messageId, messageBlock) {
    const message = chat[messageId];
    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    const images = message.portraitImage
        ? [
            { type: 1, label: '1', source: 'force_avatar' },
            { type: 4, label: '3', source: 'thirdImage' },
            { type: 3, label: 'portrait', source: 'portraitImage' },
        ]
        : [
            { type: 1, label: '1', source: 'force_avatar' },
            { type: 2, label: '2', source: 'secondImage' },
            { type: 4, label: '3', source: 'thirdImage' },
            { type: 5, label: '4', source: 'fourthImage' },
        ];
    const customButtons = [];

    for (const image of images) {
        if (image.type !== 1 && !message[image.source]) {
            continue;
        }
        const buttonIndex = customButtons.length;
        customButtons.push(
            {
                text: `Mirror H ${image.label}`,
                result: POPUP_RESULT.CUSTOM1 + buttonIndex,
                action: () => mirrorImage(message, messageBlock, image.type, 'horizontal'),
            },
            {
                text: `Mirror V ${image.label}`,
                result: POPUP_RESULT.CUSTOM1 + buttonIndex + 1,
                action: () => mirrorImage(message, messageBlock, image.type, 'vertical'),
            },
        );
    }

    if (!customButtons.length) {
        return;
    }

    await Popup.show.confirm(t`Mirror image`, t`Choose an image and direction.`, {
        okButton: false,
        cancelButton: 'Cancel',
        customButtons,
        wide: true,
    });
    await eventSource.emit(event_types.MESSAGE_UPDATED, messageId);
    await saveChatConditional();
}

/**
 * Swaps two image slots and updates their DOM elements.
 * @param {ChatMessage} message
 * @param {JQuery<HTMLElement>} messageBlock
 * @param {1|2|3|4} firstSlot
 * @param {1|2|3|4} secondSlot
 * @returns {void}
 */
function swapImageSlots(message, messageBlock, firstSlot, secondSlot) {
    const imageProperties = ['force_avatar', 'secondImage', 'thirdImage', 'fourthImage'];
    const firstProperty = imageProperties[firstSlot - 1];
    const secondProperty = imageProperties[secondSlot - 1];
    const firstImage = message[firstProperty];
    const firstMirror = message.imageMirrors?.[firstProperty];
    const secondMirror = message.imageMirrors?.[secondProperty];

    message[firstProperty] = message[secondProperty] || null;
    message[secondProperty] = firstImage || null;
    if (firstMirror || secondMirror) {
        message.imageMirrors = message.imageMirrors || {};
        if (message[firstProperty]) {
            message.imageMirrors[firstProperty] = secondMirror || {};
        } else {
            delete message.imageMirrors[firstProperty];
        }
        if (message[secondProperty]) {
            message.imageMirrors[secondProperty] = firstMirror || {};
        } else {
            delete message.imageMirrors[secondProperty];
        }
    }

    const renderTypes = { 1: 1, 2: 2, 3: 4, 4: 5 };
    applyImageToDivs(message, messageBlock, renderTypes[firstSlot]);
    applyImageToDivs(message, messageBlock, renderTypes[secondSlot]);
}

/**
 * Flips the square image slots horizontally: 1 <-> 2 and 3 <-> 4.
 * Does nothing while a portrait image is assigned.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function flipImagesHorizontally(messageId, messageBlock) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    if (message.portraitImage) {
        return;
    }

    swapImageSlots(message, messageBlock, 1, 2);
    swapImageSlots(message, messageBlock, 3, 4);
    await updateMessageImages(messageId, message, messageBlock);
}

/**
 * Opens a popup to choose two image slots to swap.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function openImageSwapper(messageId, messageBlock) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    const availableSlots = [
        { slot: 1, label: 'Avatar', image: message.force_avatar || true },
        { slot: 2, label: 'Second image', image: message.secondImage },
        { slot: 3, label: 'Third image', image: message.thirdImage },
        { slot: 4, label: 'Fourth image', image: message.fourthImage },
    ].filter(item => item.image);
    const pairs = [];

    for (let first = 0; first < availableSlots.length; first++) {
        for (let second = first + 1; second < availableSlots.length; second++) {
            pairs.push([availableSlots[first], availableSlots[second]]);
        }
    }

    if (pairs.length === 0) {
        return;
    }

    let selectedPair;
    const customButtons = pairs.map(([first, second], index) => ({
        text: `${first.slot} <-> ${second.slot}`,
        result: POPUP_RESULT.CUSTOM1 + index,
        action: () => {
            selectedPair = [first.slot, second.slot];
        },
    }));

    const popupResult = await Popup.show.confirm(
        t`Swap message images.`,
        t`Choose two image slots to swap.`,
        {
            okButton: false,
            cancelButton: 'Cancel',
            customButtons,
            wide: true
        },
    );

    if (!popupResult) {
        return;
    }

    if (selectedPair) {
        swapImageSlots(message, messageBlock, selectedPair[0], selectedPair[1]);
        await updateMessageImages(messageId, message, messageBlock);
    }
}

/**
 * Opens a popup to choose an assigned message image slot to recrop.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function openImageRecropper(messageId, messageBlock) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    const availableSlots = [
        { type: 1, label: t`Avatar`, source: 'force_avatar', image: message.force_avatar },
        { type: 2, label: t`Second image`, source: 'secondImage', image: message.secondImage },
        { type: 3, label: t`Portrait`, source: 'portraitImage', image: message.portraitImage },
        { type: 4, label: t`Third image`, source: 'thirdImage', image: message.thirdImage },
        { type: 5, label: t`Fourth image`, source: 'fourthImage', image: message.fourthImage },
    ].filter(item => item.image);

    if (availableSlots.length === 0) {
        toastr.info(t`No images to recrop.`);
        return;
    }

    let selectedSlot;
    const customButtons = availableSlots.map((slot, index) => ({
        text: slot.label,
        result: POPUP_RESULT.CUSTOM1 + index,
        action: () => {
            selectedSlot = slot;
        },
    }));

    const popupResult = await Popup.show.confirm(
        t`Recrop message image.`,
        t`Choose an image slot to recrop.`,
        {
            okButton: false,
            cancelButton: 'Cancel',
            customButtons,
            wide: true,
        },
    );

    if (!popupResult || !selectedSlot) {
        return;
    }

    try {
        const croppedDataUrl = await recropImageUrl(selectedSlot.image, selectedSlot.source);
        if (!croppedDataUrl) {
            return;
        }

        const processedImage = await createThumbnail(croppedDataUrl, null, null, 'image/webp', false);
        const base64Data = processedImage.split(',')[1];
        const targetFileName = appendCropTimestamp(selectedSlot.image);
        const newImageUrl = await saveBase64AsFile(base64Data, 'messageImages', targetFileName, 'webp');
        message[selectedSlot.source] = newImageUrl;
        await updateMessageImages(messageId, message, messageBlock, [selectedSlot.type]);
    } catch (error) {
        console.error('Could not recrop image', error);
        toastr.error(t`Could not recrop the image.`);
    }
}

/**
 * Copy message images from one message to another.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
async function copyMessageImages(messageId, messageBlock) {
    if (chat?.length <= 1) {
        return;
    }

    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    let operation = 'id';
    const customButtons = [];

    const previousButton =
    {
        text: 'From previous',
        result: POPUP_RESULT.AFFIRMATIVE,
        action: () => {
            operation = 'previous';
        }
    };

    const nextButton =
    {
        text: 'From next',
        result: POPUP_RESULT.AFFIRMATIVE,
        action: () => {
            operation = 'next';
        }
    };


    if (messageId > 0) {
        customButtons.push(previousButton);
    }

    if (messageId < chat.length - 1) {
        customButtons.push(nextButton);
    }

    const popupResult = await Popup.show.input(
        t`Copy images from message.`,
        t`<p>Input the id of the message from which to copy images.</p>`,
        messageId.toString(),
        {
            okButton: 'OK', cancelButton: true, customButtons
        },
    );

    if (popupResult) {
        switch (operation) {
            case 'previous':
                const previousMessageId = messageId - 1;
                if (isValidMessageId(previousMessageId)) {
                    copyImagesToMessage(previousMessageId, messageId, messageBlock);
                }
                break;
            case 'next':
                const nextMessageId = messageId + 1;
                if (isValidMessageId(nextMessageId)) {
                    copyImagesToMessage(nextMessageId, messageId, messageBlock);
                }
                break;
            case 'id':
                const sourceMessageId = parseInt(popupResult.trim());
                if (isValidMessageId(sourceMessageId)) {
                    copyImagesToMessage(sourceMessageId, messageId, messageBlock);
                }
                break;
        }

    }

}

async function copyImagesToMessage(sourceMessageId, targetMessageId, messageBlock) {
    const sourceMessage = chat[sourceMessageId];
    const targetMessage = chat[targetMessageId];

    if (!sourceMessage || !targetMessage) {
        console.warn('Failed to find messages with ids', sourceMessageId, targetMessageId);
        return;
    }

    targetMessage.imageMirrors = sourceMessage.imageMirrors
        ? JSON.parse(JSON.stringify(sourceMessage.imageMirrors))
        : undefined;

    if (sourceMessage.force_avatar) {
        targetMessage.force_avatar = sourceMessage.force_avatar;
        applyImageToDivs(targetMessage, messageBlock, 1);
    }

    if (sourceMessage.thirdImage) {
        targetMessage.thirdImage = sourceMessage.thirdImage;
        applyImageToDivs(targetMessage, messageBlock, 4);
    }

    if (sourceMessage.portraitImage) {
        clearSquareImages(targetMessage, messageBlock);
        targetMessage.portraitImage = sourceMessage.portraitImage;
        applyImageToDivs(targetMessage, messageBlock, 3);
    }

    if (sourceMessage.secondImage || sourceMessage.fourthImage) {
        clearPortraitImage(targetMessage, messageBlock);
        $(messageBlock).find('.secondAvatarImage, .fourthAvatarImage').attr('src', '');
        $(messageBlock).find('.secondAvatarDiv, .fourthAvatar').css('display', 'none');
        targetMessage.secondImage = sourceMessage.secondImage;
        targetMessage.fourthImage = sourceMessage.fourthImage;
        if (targetMessage.secondImage) {
            applyImageToDivs(targetMessage, messageBlock, 2);
        }
        if (targetMessage.fourthImage) {
            applyImageToDivs(targetMessage, messageBlock, 5);
        }
    }

    await eventSource.emit(event_types.MESSAGE_UPDATED, targetMessageId);
    await saveChatConditional();
}

/**
 * Adds or edits second image of the message.
 * @param {number} messageId
 * @param {JQuery<HTMLElement>} messageBlock
 * @returns {Promise<void>}
 */
function addSecondImage(messageId, messageBlock) {
    const message = chat[messageId];

    if (!message) {
        console.warn('Failed to find message with id', messageId);
        return;
    }

    $('#embed_file_input')
        .off('change')
        .on('change', parseAndUploadEmbed)
        .trigger('click');

    async function parseAndUploadEmbed(e) {
        const file = e.target.files[0];
        if (!file) return;

        const isValid = await validateFile(file);

        if (!isValid) {
            $('#file_form').trigger('reset');
            return;
        }

        console.log('Uploading second image for message', message, file);
        const sanitizedFileName = await getSanitizedFilename(file.name);
        console.log('Sanitized file name:', sanitizedFileName);

        const uploaded = await uploadImage(message, 'secondImage', 'embed_file_input', true, { fileName: sanitizedFileName });
        if (uploaded) {
            await updateMessageImages(messageId, message, messageBlock, [2]);
        }
    }
}

/**
 * Applies one of the message's images to its corresponding DOM element.
 * @param {ChatMessage} messageObject
 * @param {JQuery<HTMLElement>} messageDiv
 * @param {1|2|3|4|5} imageType 1 for the primary avatar, 2 for the second image, 3 for the portrait image, 4 for the third image, or 5 for the fourth image.
 * @returns {Promise<void>}
 */
export async function applyImageToDivs(messageObject, messageDiv, imageType) {
    if (!messageDiv || !messageObject || ![1, 2, 3, 4, 5].includes(imageType)) {
        return;
    }

    console.log('Applying message image to message divs if applicable.', messageObject, messageDiv, imageType);

    const mesAvatarWrapper = $(messageDiv).find('.mesAvatarWrapper');
    const originalAvatarImg = $(messageDiv).find('.avatarImage');
    const secondImageDiv = $(messageDiv).find('.secondAvatarDiv');
    const secondAvatarImg = $(messageDiv).find('.secondAvatarImage');
    const extraImagesWrapper = $(messageDiv).find('.mesExtraImagesWrapper');
    const portraitImageElement = $(messageDiv).find('.portraitImage');
    const portraitContainer = $(messageDiv).find('.portrait');
    const thirdImageImg = $(messageDiv).find('.thirdAvatarImage');
    const thirdImageDiv = $(messageDiv).find('.thirdAvatar');
    const fourthImageImg = $(messageDiv).find('.fourthAvatarImage');
    const fourthImageDiv = $(messageDiv).find('.fourthAvatar');
    const portraitHr = extraImagesWrapper.find('.imageDivider');
    const hr = $(mesAvatarWrapper).find('.imageDivider');
    const imageTargets = {
        1: [originalAvatarImg, 'force_avatar'],
        2: [secondAvatarImg, 'secondImage'],
        3: [portraitImageElement, 'portraitImage'],
        4: [thirdImageImg, 'thirdImage'],
        5: [fourthImageImg, 'fourthImage'],
    };
    const imageTarget = imageTargets[imageType];
    if (!imageTarget) {
        console.warn('Unknown image type', imageType);
        return;
    }

    switch (imageType) {
        case 1:
            if (messageObject.force_avatar) {
                originalAvatarImg.attr('src', messageObject.force_avatar);
            }
            break;
        case 2:
            if (messageObject.secondImage) {
                secondAvatarImg.attr('src', messageObject.secondImage);
                secondImageDiv.css('display', 'block');
            } else {
                secondAvatarImg.attr('src', '');
                secondImageDiv.css('display', 'none');
            }
            portraitHr.css('display', messageObject.secondImage || messageObject.fourthImage ? 'block' : 'none');
            break;
        case 3:
            if (messageObject.portraitImage) {
                portraitImageElement.attr('src', messageObject.portraitImage);
                portraitContainer.css('display', 'block');
            } else {
                portraitImageElement.attr('src', '');
                portraitContainer.css('display', 'none');
            }
            break;
        case 4:
            if (messageObject.thirdImage) {
                thirdImageImg.attr('src', messageObject.thirdImage);
                thirdImageDiv.css('display', 'block');
                hr.css('display', 'block');
            } else {
                thirdImageImg.attr('src', '');
                thirdImageDiv.css('display', 'none');
                hr.css('display', 'none');
            }
            break;
        case 5:
            if (messageObject.fourthImage) {
                fourthImageImg.attr('src', messageObject.fourthImage);
                fourthImageDiv.css('display', 'block');
            } else {
                fourthImageImg.attr('src', '');
                fourthImageDiv.css('display', 'none');
            }
            portraitHr.css('display', messageObject.secondImage || messageObject.fourthImage ? 'block' : 'none');
            break;
    }

    applyImageMirror(imageTarget[0], messageObject, imageTarget[1]);
}

/**
 * Applies the saved mirror state to an image element.
 * @param {JQuery<HTMLElement>} imageElement
 * @param {ChatMessage} message
 * @param {string} imageSource
 * @returns {void}
 */
function applyImageMirror(imageElement, message, imageSource) {
    const mirror = message.imageMirrors?.[imageSource];
    const transforms = [];
    if (mirror?.horizontal) transforms.push('scaleX(-1)');
    if (mirror?.vertical) transforms.push('scaleY(-1)');
    imageElement.css('transform', transforms.join(' ') || 'none');
}

/**
 * Upload second image.
 * @param {object} message Message object
 * @param {string} imageSource Message image source property
 * @param {string} inputId The ID of the file input element.
 * @param {boolean} autoCrop Whether to automatically crop the image.
 * @returns {Promise<void>} A promise that resolves when file is uploaded.
 */
/**
 * Persists a message image change and optionally rerenders image slots.
 * @param {number} messageId
 * @param {ChatMessage} message
 * @param {JQuery<HTMLElement>} messageBlock
 * @param {(1|2|3|4|5)[]} imageTypes
 * @returns {Promise<void>}
 */
async function updateMessageImages(messageId, message, messageBlock, imageTypes = []) {
    await eventSource.emit(event_types.MESSAGE_UPDATED, messageId);
    await saveChatConditional();
    for (const imageType of imageTypes) {
        applyImageToDivs(message, messageBlock, imageType);
    }
}

/**
 * Uploads an image to a message image property.
 * @param {ChatMessage} message Message object.
 * @param {string} imageSource Message image source property.
 * @param {string} inputId The ID of the file input element.
 * @param {boolean} autoCrop Whether to automatically crop the image.
 * @param {object} [options] Optional upload parameters.
 * @param {string} [options.fileName] Target file name override so message[imageSource] is not mutated before upload completes.
 * @returns {Promise<boolean>} True if the image was uploaded, false if cancelled or failed.
 */
export async function uploadImage(message, imageSource, inputId = 'file_form_input', autoCrop = true, { fileName } = {}) {
    try {
        if (!message) return false;
        if (!message.extra) message.extra = {};
        const fileInput = document.getElementById(inputId);
        if (!(fileInput instanceof HTMLInputElement)) return false;
        const file = fileInput.files[0];
        if (!file) return false;

        if (!file.type.startsWith('image/')) {
            toastr.error(t`Second image must be an image file.`);
            console.error('Second image must be an image file.');
            return false;
        }

        const fileBase64 = await getBase64Async(file);
        const cropResult = await cropImageIfNeeded(fileBase64, imageSource);
        if (!cropResult) {
            return false;
        }

        // Aspect ratio is already enforced by the cropper, so skip createThumbnail's center-square crop.
        const processedImage = await createThumbnail(cropResult.dataUrl, null, null, 'image/webp', false);
        const base64Data = processedImage.split(',')[1];
        const baseFileName = fileName ?? message[imageSource];
        const targetFileName = cropResult.cropped ? appendCropTimestamp(baseFileName) : baseFileName;
        const imageUrl = await saveBase64AsFile(base64Data, 'messageImages', targetFileName, 'webp');
        message[imageSource] = imageUrl;
        console.log('Second image uploaded:', imageUrl);
        return true;

    } catch (error) {
        console.error('Could not upload file', error);
        toastr.error(t`Either the file is corrupted or its format is not supported.`, t`Could not upload the file`);
        return false;
    } finally {
        $('#file_form').trigger('reset');
    }
}

/**
 * Appends file content to the message text.
 * @param {ChatMessage} message Message object
 * @param {string} messageText Message text
 * @returns {Promise<string>} Message text with file content appended.
 */
export async function appendFileContent(message, messageText) {
    if (!message || !message.extra || typeof message.extra !== 'object') {
        return messageText;
    }
    if (message.extra.fileLength >= 0) {
        delete message.extra.fileLength;
    }
    if (Array.isArray(message.extra?.files) && message.extra.files.length > 0) {
        const fileTexts = [];
        for (const file of message.extra.files) {
            const fileText = file.text || (await getFileAttachment(file.url));
            if (fileText) {
                fileTexts.push(fileText);
            }
        }
        if (!fileTexts.length) {
            return messageText;
        }
        const mergedFileTexts = fileTexts.join('\n\n') + '\n\n';
        message.extra.fileLength = mergedFileTexts.length;
        return mergedFileTexts + messageText;
    }
    return messageText;
}

/**
 * Replaces style tags in the message text with custom tags with encoded content.
 * @param {string} text
 * @returns {string} Encoded message text
 * @copyright https://github.com/kwaroran/risuAI
 */
export function encodeStyleTags(text) {
    const styleRegex = /<style>(.+?)<\/style>/gims;
    return text.replaceAll(styleRegex, (_, match) => {
        return `<custom-style>${encodeURIComponent(match)}</custom-style>`;
    });
}

/**
 * Checks if a URL points to a resource outside of this origin.
 * @param {string} url URL to check
 * @returns {boolean} True if the URL is external
 */
function isExternalUrl(url) {
    const value = String(url ?? '').trim();
    if (!value) {
        return false;
    }

    try {
        // Resolve it like the browser would, so that every spelling of a URL is compared the same way
        const resolved = new URL(value, window.location.href);
        const networkProtocols = ['http:', 'https:', 'ws:', 'wss:', 'ftp:'];
        return networkProtocols.includes(resolved.protocol) && resolved.origin !== window.location.origin;
    } catch {
        return true;
    }
}

/**
 * Resolves the escapes in a piece of CSS.
 * @param {string} text CSS text with normalized line breaks
 * @param {(char: string) => string} [mapEscaped] Called for every character that came from an escape, to replace it
 * @returns {string} The text with its escapes resolved
 */
function unescapeCss(text, mapEscaped = (char) => char) {
    return text.replace(/\\(?:([0-9a-f]{1,6})[ \t\n]?|([\s\S]))/gi, (_, hex, char) => {
        if (!hex) return char === '\n' ? '' : mapEscaped(char);
        const codePoint = parseInt(hex, 16);
        return mapEscaped(codePoint > 0 && codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : '\uFFFD');
    });
}

/**
 * Collects the contents of all strings in a piece of CSS, the way a browser splits it into strings and comments.
 * @param {string} text CSS text with normalized line breaks
 * @returns {string[]} String contents, with their escapes still in place
 */
function getCssStrings(text) {
    const strings = [];
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === '\\') {
            i++;
        } else if (char === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end === -1 ? text.length : end + 1;
        } else if (char === '"' || char === '\'') {
            let end = i + 1;
            // A string ends at its quote, at a line break, or with the text
            while (end < text.length && text[end] !== char && text[end] !== '\n') {
                end += text[end] === '\\' ? 2 : 1;
            }
            strings.push(text.slice(i + 1, end));
            i = end;
        }
    }
    return strings;
}

/**
 * Checks if a CSS value references a resource outside of this origin.
 * This does not parse CSS. It looks at everything that could be a resource reference, and rather reports one too many:
 * every url(), and every string, as a string can become a reference through image-set() or var().
 * @param {string} value CSS declaration value, or the text of a style attribute
 * @returns {boolean} True if the value contains an external reference
 */
export function hasExternalCssReference(value) {
    const text = String(value ?? '').replace(/\r\n?|\f/g, '\n');
    const leadingNoise = /^(?:\s|\/\*[\s\S]*?\*\/)*/;

    // url(...) with a quoted or unquoted argument. Escapes are resolved first, as they can be part of the function name.
    // The start of the argument decides where it points to.
    // An escaped parenthesis does not end the argument, so it is set aside while the argument is cut out.
    const escapedParenthesis = '\uE000';
    for (const match of unescapeCss(text, char => char === ')' ? escapedParenthesis : char).matchAll(/url\(([^)]*)/gi)) {
        const reference = match[1].replaceAll(escapedParenthesis, ')').replace(leadingNoise, '').replace(/^["']/, '');
        if (isExternalUrl(reference)) {
            return true;
        }
    }

    return getCssStrings(text).some(string => isExternalUrl(unescapeCss(string)));
}

/**
 * Sanitizes custom style tags in the message text to prevent DOM pollution.
 * @param {string} text Message text
 * @param {object} options Options object
 * @param {string} options.prefix Prefix the selectors with this value
 * @returns {string} Sanitized message text
 * @copyright https://github.com/kwaroran/risuAI
 */
export function decodeStyleTags(text, { prefix } = { prefix: '.mes_text ' }) {
    const styleDecodeRegex = /<custom-style>(.+?)<\/custom-style>/gms;
    const mediaAllowed = isExternalMediaAllowed();

    function sanitizeRule(rule) {
        if (Array.isArray(rule.selectors)) {
            for (let i = 0; i < rule.selectors.length; i++) {
                const selector = rule.selectors[i];
                if (selector) {
                    rule.selectors[i] = prefix + sanitizeSelector(selector);
                }
            }
        }
        if (!mediaAllowed && Array.isArray(rule.declarations) && rule.declarations.length > 0) {
            rule.declarations = rule.declarations.filter(declaration => !hasExternalCssReference(declaration.value));
        }
    }

    function sanitizeSelector(selector) {
        // Handle pseudo-classes that can contain nested selectors
        const pseudoClasses = ['has', 'not', 'where', 'is', 'matches', 'any'];
        const pseudoRegex = new RegExp(`:(${pseudoClasses.join('|')})\\(([^)]+)\\)`, 'g');

        // First, sanitize any nested selectors within pseudo-classes
        selector = selector.replace(pseudoRegex, (match, pseudoClass, content) => {
            // Recursively sanitize the content within the pseudo-class
            const sanitizedContent = sanitizeSimpleSelector(content);
            return `:${pseudoClass}(${sanitizedContent})`;
        });

        // Then sanitize the main selector parts
        return sanitizeSimpleSelector(selector);
    }

    function sanitizeSimpleSelector(selector) {
        // Split by spaces but preserve complex selectors
        return selector.split(/\s+/).map((part) => {
            // Handle class selectors, but preserve pseudo-classes and other complex parts
            return part.replace(/\.([\w-]+)/g, (match, className) => {
                // Don't modify if it's already prefixed with 'custom-'
                if (className.startsWith('custom-')) {
                    return match;
                }
                return `.custom-${className}`;
            });
        }).join(' ');
    }

    function sanitizeRuleSet(ruleSet) {
        if (Array.isArray(ruleSet.selectors) || Array.isArray(ruleSet.declarations)) {
            sanitizeRule(ruleSet);
        }

        if (Array.isArray(ruleSet.rules)) {
            ruleSet.rules = ruleSet.rules.filter(rule => rule.type !== 'import');

            for (const mediaRule of ruleSet.rules) {
                sanitizeRuleSet(mediaRule);
            }
        }
    }

    return text.replaceAll(styleDecodeRegex, (_, style) => {
        try {
            let styleCleaned = decodeURIComponent(style).replaceAll(/<br\/>/g, '');
            const ast = css.parse(styleCleaned);
            const sheet = ast?.stylesheet;
            if (sheet) {
                sanitizeRuleSet(ast.stylesheet);
            }
            // The CSS is placed into HTML as text, so it must not be able to end the style element
            const styleText = css.stringify(ast).replace(/<\//g, '<\\/');
            return `<style>${styleText}</style>`;
        } catch (error) {
            return `CSS ERROR: ${error}`;
        }
    });
}

/**
 * Class to manage style preferences for characters.
 */
class StylesPreference {
    /**
     * Creates a new StylesPreference instance.
     * @param {string|null} avatarId - The avatar ID of the character
     */
    constructor(avatarId) {
        this.avatarId = avatarId;
    }

    /**
     * Gets the account storage key for the style preference.
     */
    get key() {
        return `AllowGlobalStyles-${this.avatarId}`;
    }

    /**
     * Checks if a preference exists for this character.
     * @returns {boolean} True if preference exists, false otherwise
     */
    exists() {
        return this.avatarId
            ? accountStorage.getItem(this.key) !== null
            : true; // No character == assume preference is set
    }

    /**
     * Gets the current style preference.
     * @returns {boolean} True if global styles are allowed, false otherwise
     */
    get() {
        return this.avatarId
            ? accountStorage.getItem(this.key) === 'true'
            : false; // Always disabled when creating a new character
    }

    /**
     * Sets the global styles preference.
     * @param {boolean} allowed - Whether global styles are allowed
     */
    set(allowed) {
        if (this.avatarId) {
            accountStorage.setItem(this.key, String(allowed));
        }
    }
}

/**
 * Formats creator notes in the message text.
 * @param {string} text Raw Markdown text
 * @param {string} avatarId Avatar ID
 * @returns {string} Formatted HTML text
 */
export function formatCreatorNotes(text, avatarId) {
    const preference = new StylesPreference(avatarId);
    const sanitizeStyles = !preference.get();
    const decodeStyleParam = { prefix: sanitizeStyles ? '#creator_notes_spoiler ' : '' };
    /** @type {DOMPurify.Config} */
    const config = {
        RETURN_DOM: false,
        RETURN_DOM_FRAGMENT: false,
        RETURN_TRUSTED_TYPE: false,
        MESSAGE_SANITIZE: true,
        ADD_TAGS: ['custom-style'],
    };

    let html = converter.makeHtml(substituteParams(text));
    html = encodeStyleTags(html);
    html = DOMPurify.sanitize(html, config);
    html = decodeStyleTags(html, decodeStyleParam);

    return html;
}

async function openGlobalStylesPreferenceDialog() {
    if (selected_group) {
        toastr.info(t`To change the global styles preference, please select a character individually.`);
        return;
    }

    const entityId = getCurrentEntityId();
    const preference = new StylesPreference(entityId);
    const currentValue = preference.get();

    const template = $(await renderTemplateAsync('globalStylesPreference'));

    const allowedRadio = template.find('#global_styles_allowed');
    const forbiddenRadio = template.find('#global_styles_forbidden');

    allowedRadio.on('change', () => {
        preference.set(true);
        allowedRadio.prop('checked', true);
        forbiddenRadio.prop('checked', false);
    });

    forbiddenRadio.on('change', () => {
        preference.set(false);
        allowedRadio.prop('checked', false);
        forbiddenRadio.prop('checked', true);
    });

    const currentPreferenceRadio = currentValue ? allowedRadio : forbiddenRadio;
    template.find(currentPreferenceRadio).prop('checked', true);

    await callGenericPopup(template, POPUP_TYPE.TEXT, '', { wide: false, large: false });

    // Re-render the notes if the preference changed
    const newValue = preference.get();
    if (newValue !== currentValue) {
        $('#rm_button_selected_ch').trigger('click');
        setGlobalStylesButtonClass(newValue);
    }
}

async function checkForCreatorNotesStyles() {
    // Don't do anything if in group chat or not in a chat
    if (selected_group || this_chid === undefined) {
        return;
    }

    const notes = characters[this_chid].data?.creator_notes || characters[this_chid].creatorcomment;
    const avatarId = characters[this_chid].avatar;
    const styleContents = getStyleContentsFromMarkdown(notes);

    if (!styleContents) {
        setGlobalStylesButtonClass(null);
        return;
    }

    const preference = new StylesPreference(avatarId);
    const hasPreference = preference.exists();
    if (!hasPreference) {
        const template = $(await renderTemplateAsync('globalStylesPopup'));
        template.find('textarea').val(styleContents);
        const confirmResult = await callGenericPopup(template, POPUP_TYPE.CONFIRM, '', {
            wide: false,
            large: false,
            okButton: t`Just to Creator's Notes`,
            cancelButton: t`Apply to the entire app`,
        });

        switch (confirmResult) {
            case POPUP_RESULT.AFFIRMATIVE:
                preference.set(false);
                break;
            case POPUP_RESULT.NEGATIVE:
                preference.set(true);
                break;
            case POPUP_RESULT.CANCELLED:
                preference.set(false);
                break;
        }

        $('#rm_button_selected_ch').trigger('click');
    }

    const currentPreference = preference.get();
    setGlobalStylesButtonClass(currentPreference);
}

/**
 * Sets the class of the global styles button based on the state.
 * @param {boolean|null} state State of the button
 */
function setGlobalStylesButtonClass(state) {
    const button = $('#creators_note_styles_button');
    button.toggleClass('empty', state === null);
    button.toggleClass('allowed', state === true);
    button.toggleClass('forbidden', state === false);
}

/**
 * Extracts the contents of all style elements from the Markdown text.
 * @param {string} text Markdown text
 * @returns {string} The joined contents of all style elements
 */
function getStyleContentsFromMarkdown(text) {
    if (!text) {
        return '';
    }

    const html = converter.makeHtml(substituteParams(text));
    const parsedDocument = new DOMParser().parseFromString(html, 'text/html');
    const styleElements = Array.from(parsedDocument.querySelectorAll('style'));
    return styleElements
        .filter(s => s.textContent.trim().length > 0)
        .map(s => s.textContent.trim())
        .join('\n\n');
}

async function openExternalMediaOverridesDialog() {
    const entityId = getCurrentEntityId();

    if (!entityId) {
        toastr.info(t`No character or group selected`);
        return;
    }

    const template = $(await renderTemplateAsync('forbidMedia'));
    template.find('.forbid_media_global_state_forbidden').toggle(power_user.forbid_external_media);
    template.find('.forbid_media_global_state_allowed').toggle(!power_user.forbid_external_media);

    if (power_user.external_media_allowed_overrides.includes(entityId)) {
        template.find('#forbid_media_override_allowed').prop('checked', true);
    } else if (power_user.external_media_forbidden_overrides.includes(entityId)) {
        template.find('#forbid_media_override_forbidden').prop('checked', true);
    } else {
        template.find('#forbid_media_override_global').prop('checked', true);
    }

    callGenericPopup(template, POPUP_TYPE.TEXT, '', { wide: false, large: false });
}

export function getCurrentEntityId() {
    if (selected_group) {
        return String(selected_group);
    }

    return characters[this_chid]?.avatar ?? null;
}

export function isExternalMediaAllowed() {
    const entityId = getCurrentEntityId();
    if (!entityId) {
        return !power_user.forbid_external_media;
    }

    if (power_user.external_media_allowed_overrides.includes(entityId)) {
        return true;
    }

    if (power_user.external_media_forbidden_overrides.includes(entityId)) {
        return false;
    }

    return !power_user.forbid_external_media;
}

/**
 * Expands the message media attachment.
 * @param {number} messageId Message ID
 * @param {number} mediaIndex Media index
 * @returns {HTMLElement} Enlarged media element
 */
function expandMessageMedia(messageId, mediaIndex) {
    if (isNaN(messageId) || isNaN(mediaIndex)) {
        console.warn('Invalid message ID or media index');
        return;
    }

    /** @type {ChatMessage} */
    const message = chat[messageId];

    if (!Array.isArray(message?.extra?.media) || message.extra.media.length === 0) {
        console.warn('Message has no media to expand');
        return;
    }

    const mediaAttachment = message.extra.media[mediaIndex];
    const title = mediaAttachment.title || message.extra.title || '';

    if (!mediaAttachment) {
        return;
    }

    if (mediaAttachment.type === MEDIA_TYPE.AUDIO) {
        console.warn('Audio media cannot be expanded');
        return;
    }

    /**
     * Gets the media element based on its type.
     * @returns {HTMLElement} Media element
     */
    function getMediaElement() {
        function getImageElement() {
            const img = document.createElement('img');
            img.src = mediaAttachment.url;
            img.classList.add('img_enlarged');
            return img;
        }

        function getVideoElement() {
            const video = document.createElement('video');
            video.src = mediaAttachment.url;
            video.classList.add('img_enlarged');
            video.controls = true;
            video.autoplay = true;
            return video;
        }

        switch (mediaAttachment.type) {
            case MEDIA_TYPE.IMAGE:
                return getImageElement();
            case MEDIA_TYPE.VIDEO:
                return getVideoElement();
        }

        console.warn('Unsupported media type for enlargement:', mediaAttachment.type);
        return getImageElement();
    }

    const mediaElement = getMediaElement();
    const mediaHolder = document.createElement('div');
    mediaHolder.classList.add('img_enlarged_holder');
    mediaHolder.append(mediaElement);
    const mediaContainer = document.createElement('div');
    mediaContainer.classList.add('img_enlarged_container');
    mediaContainer.append(mediaHolder);

    mediaElement.addEventListener('click', event => {
        const shouldZoom = !mediaElement.classList.contains('zoomed') && mediaElement.nodeName === 'IMG';
        mediaElement.classList.toggle('zoomed', shouldZoom);
        event.stopPropagation();
    });

    if (title.trim().length > 0) {
        const mediaTitlePre = document.createElement('pre');
        const mediaTitleCode = document.createElement('code');
        mediaTitleCode.classList.add('img_enlarged_title', 'txt');
        mediaTitleCode.textContent = title;
        mediaTitlePre.append(mediaTitleCode);
        mediaTitleCode.addEventListener('click', event => {
            event.stopPropagation();
        });
        mediaContainer.append(mediaTitlePre);
        addCopyToCodeBlocks(mediaContainer);
    }

    const popup = new Popup(mediaContainer, POPUP_TYPE.DISPLAY, '', { large: true, transparent: true });

    popup.dlg.style.width = 'unset';
    popup.dlg.style.height = 'unset';
    popup.dlg.addEventListener('click', () => {
        popup.completeCancelled();
    });

    popup.show();
    return mediaElement;
}

/**
 * Deletes an image from a message.
 * @param {number} messageId Message ID
 * @param {number} mediaIndex Image index
 * @param {JQuery<HTMLElement>} messageBlock Message block element
 */
async function deleteMessageMedia(messageId, mediaIndex, messageBlock) {
    if (isNaN(messageId) || isNaN(mediaIndex)) {
        console.warn('Invalid message ID or media index');
        return;
    }

    const deleteUrls = [];
    const deleteFromServerId = 'delete_media_files_checkbox';
    let deleteFromServer = true;

    const value = await Popup.show.confirm(t`Delete media from message?`, t`This action can't be undone.`, {
        okButton: t`Delete one`,
        cancelButton: false,
        customButtons: [
            {
                text: t`Delete all`,
                appendAtEnd: true,
                result: POPUP_RESULT.CUSTOM1,
            },
            {
                text: t`Cancel`,
                appendAtEnd: true,
                result: POPUP_RESULT.CANCELLED,
            },
        ],
        customInputs: [
            {
                type: 'checkbox',
                label: t`Also delete files from server`,
                id: deleteFromServerId,
                defaultState: true,
            },
        ],
        onClose: (popup) => {
            deleteFromServer = Boolean(popup.inputResults.get(deleteFromServerId) ?? false);
        },
    });

    if (!value) {
        return;
    }

    /** @type {ChatMessage} */
    const message = chat[messageId];

    if (!Array.isArray(message?.extra?.media)) {
        console.debug('Message has no media');
        return;
    }

    if (mediaIndex < 0 || mediaIndex >= message.extra.media.length) {
        console.warn('Invalid media index for message');
        return;
    }

    deleteUrls.push(message.extra.media[mediaIndex].url);
    message.extra.media.splice(mediaIndex, 1);

    if (message.extra.media_index === mediaIndex) {
        const newIndex = mediaIndex > 0 ? mediaIndex - 1 : 0;
        message.extra.media_index = clamp(newIndex, 0, message.extra.media.length - 1);
    }

    if (value === POPUP_RESULT.CUSTOM1) {
        for (const media of message.extra.media) {
            deleteUrls.push(media.url);
        }
        delete message.extra.media;
        delete message.extra.inline_image;
        delete message.extra.title;
        delete message.extra.append_title;
    }

    if (deleteFromServer) {
        for (const url of deleteUrls) {
            if (!url) continue;
            await deleteMediaFromServer(url, true);
        }
    }

    await saveChatConditional();
    appendMediaToMessage(message, messageBlock, SCROLL_BEHAVIOR.KEEP);
}

/**
 * Switches the media display mode for a message.
 * @param {number} messageId Message ID
 * @param {JQuery<HTMLElement>} messageBlock Message block element
 * @param {MEDIA_DISPLAY} targetDisplay Target display mode
 */
async function switchMessageMediaDisplay(messageId, messageBlock, targetDisplay) {
    if (isNaN(messageId)) {
        console.warn('Invalid message ID');
        return;
    }

    /** @type {ChatMessage} */
    const message = chat[messageId];

    if (!message) {
        console.warn('Message not found for ID', messageId);
        return;
    }

    if (!message.extra || typeof message.extra !== 'object') {
        message.extra = {};
    }

    message.extra.media_display = targetDisplay;
    await saveChatConditional();
    appendMediaToMessage(message, messageBlock, SCROLL_BEHAVIOR.KEEP);
}

/**
 * Deletes media file from the server.
 * @param {string} url Path to the media file on the server
 * @param {boolean} [silent=false] If true, do not show error messages
 * @returns {Promise<boolean>} True if media file was deleted, false otherwise.
 */
export async function deleteMediaFromServer(url, silent = false) {
    try {
        const result = await fetch('/api/images/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ path: url }),
        });

        if (!result.ok) {
            if (!silent) {
                const error = await result.text();
                throw new Error(error);
            }
            return false;
        }

        await eventSource.emit(event_types.MEDIA_ATTACHMENT_DELETED, url);
        return true;
    } catch (error) {
        toastr.error(String(error), t`Could not delete image`);
        console.error('Could not delete image', error);
        return false;
    }
}

/**
 * Deletes file from the server.
 * @param {string} url Path to the file on the server
 * @param {boolean} [silent=false] If true, do not show error messages
 * @returns {Promise<boolean>} True if file was deleted, false otherwise.
 */
export async function deleteFileFromServer(url, silent = false) {
    try {
        const result = await fetch('/api/files/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ path: url }),
        });

        if (!result.ok) {
            if (!silent) {
                const error = await result.text();
                throw new Error(error);
            }
            return false;
        }

        await eventSource.emit(event_types.FILE_ATTACHMENT_DELETED, url);
        return true;
    } catch (error) {
        toastr.error(String(error), t`Could not delete file`);
        console.error('Could not delete file', error);
        return false;
    }
}

/**
 * Opens file attachment in a modal.
 * @param {FileAttachment} attachment File attachment
 */
async function openFilePopup(attachment) {
    const fileText = attachment.text || (await getFileAttachment(attachment.url));

    const modalTemplate = $('<div><pre><code></code></pre></div>');
    modalTemplate.find('code').addClass('txt').text(fileText);
    modalTemplate.addClass('file_modal').addClass('textarea_compact').addClass('fontsize90p');
    addCopyToCodeBlocks(modalTemplate);

    callGenericPopup(modalTemplate, POPUP_TYPE.TEXT, '', { wide: true, large: true });
}

/**
 * Edit a file attachment in a notepad-like modal.
 * @param {FileAttachment} attachment Attachment to edit
 * @param {string} source Attachment source
 * @param {function} callback Callback function
 */
async function editAttachment(attachment, source, callback) {
    const originalFileText = attachment.text || (await getFileAttachment(attachment.url));
    const template = $(await renderExtensionTemplateAsync('attachments', 'notepad'));

    let editedFileText = originalFileText;
    template.find('[name="notepadFileContent"]').val(editedFileText).on('input', function () {
        editedFileText = String($(this).val());
    });

    let editedFileName = attachment.name;
    template.find('[name="notepadFileName"]').val(editedFileName).on('input', function () {
        editedFileName = String($(this).val());
    });

    const result = await callGenericPopup(template, POPUP_TYPE.CONFIRM, '', { wide: true, large: true, okButton: 'Save', cancelButton: 'Cancel' });

    if (result !== POPUP_RESULT.AFFIRMATIVE) {
        return;
    }

    if (editedFileText === originalFileText && editedFileName === attachment.name) {
        return;
    }

    const nullCallback = () => { };
    await deleteAttachment(attachment, source, nullCallback, false);
    const file = new File([editedFileText], editedFileName, { type: 'text/plain' });
    await uploadFileAttachmentToServer(file, source);

    callback();
}

/**
 * Downloads an attachment to the user's device.
 * @param {FileAttachment} attachment Attachment to download
 */
async function downloadAttachment(attachment) {
    const fileText = attachment.text || (await getFileAttachment(attachment.url));
    const blob = new Blob([fileText], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = attachment.name;
    a.click();
    URL.revokeObjectURL(url);
}

/**
 * Removes an attachment from the disabled list.
 * @param {FileAttachment} attachment Attachment to enable
 * @param {function} callback Success callback
 */
function enableAttachment(attachment, callback) {
    ensureAttachmentsExist();
    extension_settings.disabled_attachments = extension_settings.disabled_attachments.filter(url => url !== attachment.url);
    saveSettingsDebounced();
    callback();
}

/**
 * Adds an attachment to the disabled list.
 * @param {FileAttachment} attachment Attachment to disable
 * @param {function} callback Success callback
 */
function disableAttachment(attachment, callback) {
    ensureAttachmentsExist();
    extension_settings.disabled_attachments.push(attachment.url);
    saveSettingsDebounced();
    callback();
}

/**
 * Moves a file attachment to a different source.
 * @param {FileAttachment} attachment Attachment to moves
 * @param {string} source Source of the attachment
 * @param {function} callback Success callback
 * @returns {Promise<void>} A promise that resolves when the attachment is moved.
 */
async function moveAttachment(attachment, source, callback) {
    let selectedTarget = source;
    const targets = getAvailableTargets();
    const template = $(await renderExtensionTemplateAsync('attachments', 'move-attachment', { name: attachment.name, targets }));
    template.find('.moveAttachmentTarget').val(source).on('input', function () {
        selectedTarget = String($(this).val());
    });

    const result = await callGenericPopup(template, POPUP_TYPE.CONFIRM, '', { wide: false, large: false, okButton: 'Move', cancelButton: 'Cancel' });

    if (result !== POPUP_RESULT.AFFIRMATIVE) {
        console.debug('Move attachment cancelled');
        return;
    }

    if (selectedTarget === source) {
        console.debug('Move attachment cancelled: same source and target');
        return;
    }

    const content = await getFileAttachment(attachment.url);
    const file = new File([content], attachment.name, { type: 'text/plain' });
    await deleteAttachment(attachment, source, () => { }, false);
    await uploadFileAttachmentToServer(file, selectedTarget);
    callback();
}

/**
 * Deletes an attachment from the server and the chat.
 * @param {FileAttachment} attachment Attachment to delete
 * @param {string} source Source of the attachment
 * @param {function} callback Callback function
 * @param {boolean} [confirm=true] If true, show a confirmation dialog
 * @returns {Promise<void>} A promise that resolves when the attachment is deleted.
 */
export async function deleteAttachment(attachment, source, callback, confirm = true) {
    if (confirm) {
        const result = await callGenericPopup('Are you sure you want to delete this attachment?', POPUP_TYPE.CONFIRM);

        if (result !== POPUP_RESULT.AFFIRMATIVE) {
            return;
        }
    }

    ensureAttachmentsExist();

    switch (source) {
        case 'global':
            extension_settings.attachments = extension_settings.attachments.filter((a) => a.url !== attachment.url);
            saveSettingsDebounced();
            break;
        case 'chat':
            chat_metadata.attachments = chat_metadata.attachments.filter((a) => a.url !== attachment.url);
            saveMetadataDebounced();
            break;
        case 'character':
            extension_settings.character_attachments[characters[this_chid]?.avatar] = extension_settings.character_attachments[characters[this_chid]?.avatar].filter((a) => a.url !== attachment.url);
            break;
    }

    if (Array.isArray(extension_settings.disabled_attachments) && extension_settings.disabled_attachments.includes(attachment.url)) {
        extension_settings.disabled_attachments = extension_settings.disabled_attachments.filter(url => url !== attachment.url);
        saveSettingsDebounced();
    }

    const silent = confirm === false;
    await deleteFileFromServer(attachment.url, silent);
    callback();
}

/**
 * Determines if the attachment is disabled.
 * @param {FileAttachment} attachment Attachment to check
 * @returns {boolean} True if attachment is disabled, false otherwise.
 */
function isAttachmentDisabled(attachment) {
    return extension_settings.disabled_attachments.some(url => url === attachment?.url);
}

/**
 * Opens the attachment manager.
 */
async function openAttachmentManager() {
    /**
     * Renders a list of attachments.
     * @param {FileAttachment[]} attachments List of attachments
     * @param {string} source Source of the attachments
     */
    async function renderList(attachments, source) {
        /**
         * Sorts attachments by sortField and sortOrder.
         * @param {FileAttachment} a First attachment
         * @param {FileAttachment} b Second attachment
         * @returns {number} Sort order
         */
        function sortFn(a, b) {
            const sortValueA = a[sortField];
            const sortValueB = b[sortField];
            if (typeof sortValueA === 'string' && typeof sortValueB === 'string') {
                return sortValueA.localeCompare(sortValueB) * (sortOrder === 'asc' ? 1 : -1);
            }
            return (sortValueA - sortValueB) * (sortOrder === 'asc' ? 1 : -1);
        }

        /**
         * Filters attachments by name.
         * @param {FileAttachment} a Attachment
         * @returns {boolean} True if attachment matches the filter, false otherwise.
         */
        function filterFn(a) {
            if (!filterString) {
                return true;
            }

            return a.name.toLowerCase().includes(filterString.toLowerCase());
        }
        const sources = {
            [ATTACHMENT_SOURCE.GLOBAL]: '.globalAttachmentsList',
            [ATTACHMENT_SOURCE.CHARACTER]: '.characterAttachmentsList',
            [ATTACHMENT_SOURCE.CHAT]: '.chatAttachmentsList',
        };

        const selected = template
            .find(sources[source])
            .find('.attachmentListItemCheckbox:checked')
            .map((_, el) => $(el).closest('.attachmentListItem').attr('data-attachment-url'))
            .get();

        template.find(sources[source]).empty();

        // Sort attachments by sortField and sortOrder, and apply filter
        const sortedAttachmentList = attachments.slice().filter(filterFn).sort(sortFn);

        for (const attachment of sortedAttachmentList) {
            const isDisabled = isAttachmentDisabled(attachment);
            const attachmentTemplate = template.find('.attachmentListItemTemplate .attachmentListItem').clone();
            attachmentTemplate.toggleClass('disabled', isDisabled);
            attachmentTemplate.attr('data-attachment-url', attachment.url);
            attachmentTemplate.attr('data-attachment-source', source);
            attachmentTemplate.find('.attachmentFileIcon').attr('title', attachment.url);
            attachmentTemplate.find('.attachmentListItemName').text(attachment.name);
            attachmentTemplate.find('.attachmentListItemSize').text(humanFileSize(attachment.size));
            attachmentTemplate.find('.attachmentListItemCreated').text(new Date(attachment.created).toLocaleString());
            attachmentTemplate.find('.viewAttachmentButton').on('click', () => openFilePopup(attachment));
            attachmentTemplate.find('.editAttachmentButton').on('click', () => editAttachment(attachment, source, renderAttachments));
            attachmentTemplate.find('.deleteAttachmentButton').on('click', () => deleteAttachment(attachment, source, renderAttachments));
            attachmentTemplate.find('.downloadAttachmentButton').on('click', () => downloadAttachment(attachment));
            attachmentTemplate.find('.moveAttachmentButton').on('click', () => moveAttachment(attachment, source, renderAttachments));
            attachmentTemplate.find('.enableAttachmentButton').toggle(isDisabled).on('click', () => enableAttachment(attachment, renderAttachments));
            attachmentTemplate.find('.disableAttachmentButton').toggle(!isDisabled).on('click', () => disableAttachment(attachment, renderAttachments));
            template.find(sources[source]).append(attachmentTemplate);

            if (selected.includes(attachment.url)) {
                attachmentTemplate.find('.attachmentListItemCheckbox').prop('checked', true);
            }
        }
    }

    /**
     * Renders buttons for the attachment manager.
     */
    async function renderButtons() {
        const sources = {
            [ATTACHMENT_SOURCE.GLOBAL]: '.globalAttachmentsTitle',
            [ATTACHMENT_SOURCE.CHARACTER]: '.characterAttachmentsTitle',
            [ATTACHMENT_SOURCE.CHAT]: '.chatAttachmentsTitle',
        };

        const modal = template.find('.actionButtonsModal').hide();
        const scrapers = ScraperManager.getDataBankScrapers();

        for (const scraper of scrapers) {
            const isAvailable = await ScraperManager.isScraperAvailable(scraper.id);
            if (!isAvailable) {
                continue;
            }

            const buttonTemplate = template.find('.actionButtonTemplate .actionButton').clone();
            if (scraper.iconAvailable) {
                buttonTemplate.find('.actionButtonIcon').addClass(scraper.iconClass);
                buttonTemplate.find('.actionButtonImg').remove();
            } else {
                buttonTemplate.find('.actionButtonImg').attr('src', scraper.iconClass);
                buttonTemplate.find('.actionButtonIcon').remove();
            }
            buttonTemplate.find('.actionButtonText').text(scraper.name);
            buttonTemplate.attr('title', scraper.description);
            buttonTemplate.on('click', () => {
                const target = modal.attr('data-attachment-manager-target');
                runScraper(scraper.id, target, renderAttachments);
            });
            modal.append(buttonTemplate);
        }

        const modalButtonData = Object.entries(sources).map(entry => {
            const [source, selector] = entry;
            const button = template.find(selector).find('.openActionModalButton').get(0);

            if (!button) {
                return;
            }

            const bodyListener = (e) => {
                if (modal.is(':visible') && (!$(e.target).closest('.openActionModalButton').length)) {
                    modal.hide();
                }

                // Replay a click if the modal was already open by another button
                if ($(e.target).closest('.openActionModalButton').length && !modal.is(':visible')) {
                    modal.show();
                }
            };
            document.body.addEventListener('click', bodyListener);

            const popper = Popper.createPopper(button, modal.get(0), { placement: 'bottom-end' });
            button.addEventListener('click', () => {
                modal.attr('data-attachment-manager-target', source);
                modal.toggle();
                popper.update();
            });

            return { popper, bodyListener };
        }).filter(Boolean);

        return () => {
            modalButtonData.forEach(p => {
                const { popper, bodyListener } = p;
                popper.destroy();
                document.body.removeEventListener('click', bodyListener);
            });
            modal.remove();
        };
    }

    async function renderAttachments() {
        /** @type {FileAttachment[]} */
        const globalAttachments = extension_settings.attachments ?? [];
        /** @type {FileAttachment[]} */
        const chatAttachments = chat_metadata.attachments ?? [];
        /** @type {FileAttachment[]} */
        const characterAttachments = extension_settings.character_attachments?.[characters[this_chid]?.avatar] ?? [];

        await renderList(globalAttachments, ATTACHMENT_SOURCE.GLOBAL);
        await renderList(chatAttachments, ATTACHMENT_SOURCE.CHAT);
        await renderList(characterAttachments, ATTACHMENT_SOURCE.CHARACTER);

        const isNotCharacter = this_chid === undefined || selected_group;
        const isNotInChat = getCurrentChatId() === undefined;
        template.find('.characterAttachmentsBlock').toggle(!isNotCharacter);
        template.find('.chatAttachmentsBlock').toggle(!isNotInChat);

        const characterName = characters[this_chid]?.name || 'Anonymous';
        template.find('.characterAttachmentsName').text(characterName);

        const chatName = getCurrentChatId() || 'Unnamed chat';
        template.find('.chatAttachmentsName').text(chatName);
    }

    const dragDropHandler = new DragAndDropHandler('.popup', async (files, event) => {
        let selectedTarget = ATTACHMENT_SOURCE.GLOBAL;
        const targets = getAvailableTargets();

        const targetSelectTemplate = $(await renderExtensionTemplateAsync('attachments', 'files-dropped', { count: files.length, targets: targets }));
        targetSelectTemplate.find('.droppedFilesTarget').on('input', function () {
            selectedTarget = String($(this).val());
        });
        const result = await callGenericPopup(targetSelectTemplate, POPUP_TYPE.CONFIRM, '', { wide: false, large: false, okButton: 'Upload', cancelButton: 'Cancel' });
        if (result !== POPUP_RESULT.AFFIRMATIVE) {
            console.log('File upload cancelled');
            return;
        }
        for (const file of files) {
            await uploadFileAttachmentToServer(file, selectedTarget);
        }
        renderAttachments();
    });

    let sortField = accountStorage.getItem('DataBank_sortField') || 'created';
    let sortOrder = accountStorage.getItem('DataBank_sortOrder') || 'desc';
    let filterString = '';

    const template = $(await renderExtensionTemplateAsync('attachments', 'manager', {}));

    template.find('.attachmentSearch').on('input', function () {
        filterString = String($(this).val());
        renderAttachments();
    });
    template.find('.attachmentSort').on('change', function () {
        if (!(this instanceof HTMLSelectElement) || this.selectedOptions.length === 0) {
            return;
        }

        sortField = this.selectedOptions[0].dataset.sortField;
        sortOrder = this.selectedOptions[0].dataset.sortOrder;
        accountStorage.setItem('DataBank_sortField', sortField);
        accountStorage.setItem('DataBank_sortOrder', sortOrder);
        renderAttachments();
    });
    function handleBulkAction(action) {
        return async () => {
            const selectedAttachments = document.querySelectorAll('.attachmentListItemCheckboxContainer .attachmentListItemCheckbox:checked');

            if (selectedAttachments.length === 0) {
                toastr.info(t`No attachments selected.`, t`Data Bank`);
                return;
            }

            if (action.confirmMessage) {
                const confirm = await callGenericPopup(action.confirmMessage, POPUP_TYPE.CONFIRM);
                if (confirm !== POPUP_RESULT.AFFIRMATIVE) {
                    return;
                }
            }

            const includeDisabled = true;
            const attachments = getDataBankAttachments(includeDisabled);
            selectedAttachments.forEach(async (checkbox) => {
                const listItem = checkbox.closest('.attachmentListItem');
                if (!(listItem instanceof HTMLElement)) {
                    return;
                }
                const url = listItem.dataset.attachmentUrl;
                const source = listItem.dataset.attachmentSource;
                const attachment = attachments.find(a => a.url === url);
                if (!attachment) {
                    return;
                }
                await action.perform(attachment, source);
            });

            document.querySelectorAll('.attachmentListItemCheckbox, .attachmentsBulkEditCheckbox').forEach(checkbox => {
                if (checkbox instanceof HTMLInputElement) {
                    checkbox.checked = false;
                }
            });

            await renderAttachments();
        };
    }

    template.find('.bulkActionDisable').on('click', handleBulkAction({
        perform: (attachment) => disableAttachment(attachment, () => { }),
    }));

    template.find('.bulkActionEnable').on('click', handleBulkAction({
        perform: (attachment) => enableAttachment(attachment, () => { }),
    }));

    template.find('.bulkActionDelete').on('click', handleBulkAction({
        confirmMessage: 'Are you sure you want to delete the selected attachments?',
        perform: async (attachment, source) => await deleteAttachment(attachment, source, () => { }, false),
    }));

    template.find('.bulkActionSelectAll').on('click', () => {
        $('.attachmentListItemCheckbox:visible').each((_, checkbox) => {
            if (checkbox instanceof HTMLInputElement) {
                checkbox.checked = true;
            }
        });
    });
    template.find('.bulkActionSelectNone').on('click', () => {
        $('.attachmentListItemCheckbox:visible').each((_, checkbox) => {
            if (checkbox instanceof HTMLInputElement) {
                checkbox.checked = false;
            }
        });
    });

    const cleanupFn = await renderButtons();
    await verifyAttachments();
    await renderAttachments();
    await callGenericPopup(template, POPUP_TYPE.TEXT, '', { wide: true, large: true, okButton: 'Close', allowVerticalScrolling: true });

    cleanupFn();
    dragDropHandler.destroy();
}

/**
 * Gets a list of available targets for attachments.
 * @returns {string[]} List of available targets
 */
function getAvailableTargets() {
    const targets = Object.values(ATTACHMENT_SOURCE);

    const isNotCharacter = this_chid === undefined || selected_group;
    const isNotInChat = getCurrentChatId() === undefined;

    if (isNotCharacter) {
        targets.splice(targets.indexOf(ATTACHMENT_SOURCE.CHARACTER), 1);
    }

    if (isNotInChat) {
        targets.splice(targets.indexOf(ATTACHMENT_SOURCE.CHAT), 1);
    }

    return targets;
}

/**
 * Runs a known scraper on a source and saves the result as an attachment.
 * @param {string} scraperId Id of the scraper
 * @param {string} target Target for the attachment
 * @param {function} callback Callback function
 * @returns {Promise<void>} A promise that resolves when the source is scraped.
 */
async function runScraper(scraperId, target, callback) {
    try {
        console.log(`Running scraper ${scraperId} for ${target}`);
        const files = await ScraperManager.runDataBankScraper(scraperId);

        if (!Array.isArray(files)) {
            console.warn('Scraping returned nothing');
            return;
        }

        if (files.length === 0) {
            console.warn('Scraping returned no files');
            toastr.info(t`No files were scraped.`, t`Data Bank`);
            return;
        }

        for (const file of files) {
            await uploadFileAttachmentToServer(file, target);
        }

        toastr.success(t`Scraped ${files.length} files from ${scraperId} to ${target}.`, t`Data Bank`);
        callback();
    } catch (error) {
        console.error('Scraping failed', error);
        toastr.error(t`Check browser console for details.`, t`Scraping failed`);
    }
}

/**
 * Uploads a file attachment to the server.
 * @param {File} file File to upload
 * @param {string} target Target for the attachment
 * @returns {Promise<string>} Path to the uploaded file
 */
export async function uploadFileAttachmentToServer(file, target) {
    const isValid = await validateFile(file);

    if (!isValid) {
        return;
    }

    let base64Data = await getBase64Async(file);
    const slug = getStringHash(file.name);
    const uniqueFileName = `${Date.now()}_${slug}.txt`;

    if (isConvertible(file.type)) {
        try {
            const converter = getConverter(file.type);
            const fileText = await converter(file);
            base64Data = convertTextToBase64(fileText);
        } catch (error) {
            toastr.error(String(error), t`Could not convert file`);
            console.error('Could not convert file', error);
        }
    } else {
        const fileText = await file.text();
        base64Data = convertTextToBase64(fileText);
    }

    const fileUrl = await uploadFileAttachment(uniqueFileName, base64Data);
    const convertedSize = Math.round(base64Data.length * 0.75);

    if (!fileUrl) {
        return;
    }

    const attachment = {
        url: fileUrl,
        size: convertedSize,
        name: file.name,
        created: Date.now(),
    };

    ensureAttachmentsExist();

    switch (target) {
        case ATTACHMENT_SOURCE.GLOBAL:
            extension_settings.attachments.push(attachment);
            saveSettingsDebounced();
            break;
        case ATTACHMENT_SOURCE.CHAT:
            chat_metadata.attachments.push(attachment);
            saveMetadataDebounced();
            break;
        case ATTACHMENT_SOURCE.CHARACTER:
            extension_settings.character_attachments[characters[this_chid]?.avatar].push(attachment);
            saveSettingsDebounced();
            break;
    }

    return fileUrl;
}

function ensureAttachmentsExist() {
    if (!Array.isArray(extension_settings.disabled_attachments)) {
        extension_settings.disabled_attachments = [];
    }

    if (!Array.isArray(extension_settings.attachments)) {
        extension_settings.attachments = [];
    }

    if (!Array.isArray(chat_metadata.attachments)) {
        chat_metadata.attachments = [];
    }

    if (this_chid !== undefined && characters[this_chid]) {
        if (!extension_settings.character_attachments) {
            extension_settings.character_attachments = {};
        }

        if (!Array.isArray(extension_settings.character_attachments[characters[this_chid].avatar])) {
            extension_settings.character_attachments[characters[this_chid].avatar] = [];
        }
    }
}

/**
 * Gets all currently available attachments. Ignores disabled attachments by default.
 * @param {boolean} [includeDisabled=false] If true, include disabled attachments
 * @returns {FileAttachment[]} List of attachments
 */
export function getDataBankAttachments(includeDisabled = false) {
    ensureAttachmentsExist();
    const globalAttachments = extension_settings.attachments ?? [];
    const chatAttachments = chat_metadata.attachments ?? [];
    const characterAttachments = extension_settings.character_attachments?.[characters[this_chid]?.avatar] ?? [];

    return [...globalAttachments, ...chatAttachments, ...characterAttachments].filter(x => includeDisabled || !isAttachmentDisabled(x));
}

/**
 * Gets all attachments for a specific source. Includes disabled attachments by default.
 * @param {string} source Attachment source
 * @param {boolean} [includeDisabled=true] If true, include disabled attachments
 * @returns {FileAttachment[]} List of attachments
 */
export function getDataBankAttachmentsForSource(source, includeDisabled = true) {
    ensureAttachmentsExist();

    function getBySource() {
        switch (source) {
            case ATTACHMENT_SOURCE.GLOBAL:
                return extension_settings.attachments ?? [];
            case ATTACHMENT_SOURCE.CHAT:
                return chat_metadata.attachments ?? [];
            case ATTACHMENT_SOURCE.CHARACTER:
                return extension_settings.character_attachments?.[characters[this_chid]?.avatar] ?? [];
        }

        return [];
    }

    return getBySource().filter(x => includeDisabled || !isAttachmentDisabled(x));
}

/**
 * Verifies all attachments in the Data Bank.
 * @returns {Promise<void>} A promise that resolves when attachments are verified.
 */
async function verifyAttachments() {
    for (const source of Object.values(ATTACHMENT_SOURCE)) {
        await verifyAttachmentsForSource(source);
    }
}

/**
 * Verifies all attachments for a specific source.
 * @param {string} source Attachment source
 * @returns {Promise<void>} A promise that resolves when attachments are verified.
 */
async function verifyAttachmentsForSource(source) {
    try {
        const attachments = getDataBankAttachmentsForSource(source);
        const urls = attachments.map(a => a.url);
        const response = await fetch('/api/files/verify', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ urls }),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(error);
        }

        const verifiedUrls = await response.json();
        for (const attachment of attachments) {
            if (verifiedUrls[attachment.url] === false) {
                console.log('Deleting orphaned attachment', attachment);
                await deleteAttachment(attachment, source, () => { }, false);
            }
        }
    } catch (error) {
        console.error('Attachment verification failed', error);
    }
}

const NEUTRAL_CHAT_KEY = 'neutralChat';

export function preserveNeutralChat() {
    if (this_chid !== undefined || selected_group || name2 !== neutralCharacterName) {
        return;
    }

    sessionStorage.setItem(NEUTRAL_CHAT_KEY, JSON.stringify({ chat, chat_metadata }));
}

export function restoreNeutralChat() {
    if (this_chid !== undefined || selected_group || name2 !== neutralCharacterName) {
        return;
    }

    const neutralChat = sessionStorage.getItem(NEUTRAL_CHAT_KEY);
    if (!neutralChat) {
        return;
    }

    const { chat: neutralChatData, chat_metadata: neutralChatMetadata } = JSON.parse(neutralChat);
    chat.splice(0, chat.length, ...neutralChatData);
    updateChatMetadata(neutralChatMetadata, true);
    sessionStorage.removeItem(NEUTRAL_CHAT_KEY);
}

/**
 * Registers a file converter function.
 * @param {string} mimeType MIME type
 * @param {ConverterFunction} converter Function to convert file
 * @returns {void}
 */
export function registerFileConverter(mimeType, converter) {
    if (typeof mimeType !== 'string' || typeof converter !== 'function') {
        console.error('Invalid converter registration');
        return;
    }

    if (Object.keys(converters).includes(mimeType)) {
        console.error('Converter already registered');
        return;
    }

    converters[mimeType] = converter;
}

export function addDOMPurifyHooks() {
    // Allow target="_blank" in links
    DOMPurify.addHook('afterSanitizeAttributes', function (node) {
        if ('target' in node) {
            node.setAttribute('target', '_blank');
            node.setAttribute('rel', 'noopener');
        }
    });

    DOMPurify.addHook('uponSanitizeAttribute', (node, data, config) => {
        if (!config.MESSAGE_SANITIZE) {
            return;
        }

        /* Retain the classes on UI elements of messages that interact with the main UI */
        const permittedNodeTypes = ['BUTTON', 'DIV'];
        if (config.MESSAGE_ALLOW_SYSTEM_UI && node.classList.contains('menu_button') && permittedNodeTypes.includes(node.nodeName)) {
            return;
        }

        switch (data.attrName) {
            case 'class': {
                if (data.attrValue) {
                    data.attrValue = data.attrValue.split(' ').map((v) => {
                        if (v.startsWith('fa-') || v.startsWith('note-') || v === 'monospace') {
                            return v;
                        }

                        return 'custom-' + v;
                    }).join(' ');
                }
                break;
            }
            case 'style': {
                if (data.attrValue && !isExternalMediaAllowed() && hasExternalCssReference(data.attrValue)) {
                    console.warn('External media blocked', data.attrValue);
                    data.keepAttr = false;
                }
                break;
            }
            case 'background':
            case 'poster': {
                if (data.attrValue && !isExternalMediaAllowed() && isExternalUrl(data.attrValue)) {
                    console.warn('External media blocked', data.attrValue);
                    data.keepAttr = false;
                }
                break;
            }
            case 'src':
            case 'href':
            case 'xlink:href': {
                // Elements that load what they point to, other than the media elements that are removed as a whole
                const loadingElements = ['image', 'feimage', 'use', 'input'];
                if (data.attrValue && loadingElements.includes(node.nodeName.toLowerCase()) && !isExternalMediaAllowed() && isExternalUrl(data.attrValue)) {
                    console.warn('External media blocked', data.attrValue);
                    data.keepAttr = false;
                }
                break;
            }
        }
    });

    DOMPurify.addHook('uponSanitizeElement', (node, _, config) => {
        if (!config.MESSAGE_SANITIZE) {
            return;
        }

        // Replace line breaks with <br> in unknown elements
        if (node instanceof HTMLUnknownElement) {
            node.innerHTML = node.innerHTML.trim();

            /** @type {Text[]} */
            const candidates = [];
            const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
                const textNode = /** @type {Text} */ (walker.currentNode);
                if (!textNode.data.includes('\n')) continue;

                // Skip if this text node is within a <pre> (any ancestor)
                if (textNode.parentElement && textNode.parentElement.closest('pre')) continue;

                candidates.push(textNode);
            }

            for (const textNode of candidates) {
                const parts = textNode.data.split('\n');
                const frag = document.createDocumentFragment();
                parts.forEach((part, idx) => {
                    if (part.length) {
                        frag.appendChild(document.createTextNode(part));
                    }
                    if (idx < parts.length - 1) {
                        frag.appendChild(document.createElement('br'));
                    }
                });
                textNode.replaceWith(frag);
            }
        }

        const isMediaAllowed = isExternalMediaAllowed();
        if (isMediaAllowed) {
            return;
        }

        if (!(node instanceof Element)) {
            return;
        }

        let mediaBlocked = false;

        switch (node.tagName) {
            case 'AUDIO':
            case 'VIDEO':
            case 'SOURCE':
            case 'TRACK':
            case 'EMBED':
            case 'OBJECT':
            case 'IMG': {
                const src = node.getAttribute('src');
                const data = node.getAttribute('data');
                const srcset = node.getAttribute('srcset');

                if (srcset) {
                    const srcsetUrls = srcset.split(',');

                    for (const srcsetUrl of srcsetUrls) {
                        const [url] = srcsetUrl.trim().split(' ');

                        if (isExternalUrl(url)) {
                            console.warn('External media blocked', url);
                            node.remove();
                            mediaBlocked = true;
                            break;
                        }
                    }
                }

                if (src && isExternalUrl(src)) {
                    console.warn('External media blocked', src);
                    mediaBlocked = true;
                    node.remove();
                }

                if (data && isExternalUrl(data)) {
                    console.warn('External media blocked', data);
                    mediaBlocked = true;
                    node.remove();
                }

                if (mediaBlocked && (node instanceof HTMLMediaElement)) {
                    node.autoplay = false;
                    node.pause();
                }
            }
                break;
        }

        if (mediaBlocked) {
            const entityId = getCurrentEntityId();
            const warningShownKey = `mediaWarningShown:${entityId}`;

            if (accountStorage.getItem(warningShownKey) === null) {
                const warningToast = toastr.warning(
                    t`Use the 'Ext. Media' button to allow it. Click on this message to dismiss.`,
                    t`External media has been blocked`,
                    {
                        timeOut: 0,
                        preventDuplicates: true,
                        onclick: () => toastr.clear(warningToast),
                    },
                );

                accountStorage.setItem(warningShownKey, 'true');
            }
        }
    });
}

/**
 * Switches an image to the next or previous one in the swipe list.
 * @param {number} messageId Message ID
 * @param {JQuery<HTMLElement>} element Message element
 * @param {string} direction Swipe direction
 * @returns {Promise<void>}
 */
async function onImageSwiped(messageId, element, direction) {
    const animationClass = 'fa-fade';
    const messageMedia = element.find('.mes_img, .mes_video');

    // Current image is already animating
    if (messageMedia.hasClass(animationClass)) {
        return;
    }

    const message = chat[messageId];
    const media = message?.extra?.media;

    if (!message || !Array.isArray(media) || media.length === 0) {
        console.warn('No media found in the message');
        return;
    }

    const currentIndex = getMediaIndex(message);
    const mediaDisplay = getMediaDisplay(message);

    if (mediaDisplay !== MEDIA_DISPLAY.GALLERY) {
        console.warn('Image swiping is only supported for gallery media display');
        return;
    }

    await eventSource.emit(event_types.IMAGE_SWIPED, { message, element, direction });

    if (media.length === 1) {
        console.warn('Only one media item in the message, swiping is not applicable');
        return;
    }

    // Switch to previous image or wrap around if at the beginning
    if (direction === SWIPE_DIRECTION.LEFT) {
        const newIndex = currentIndex === 0 ? media.length - 1 : currentIndex - 1;
        message.extra.media_index = newIndex;
    }

    // Switch to next image or generate a new one if at the end
    if (direction === SWIPE_DIRECTION.RIGHT) {
        const newIndex = currentIndex === media.length - 1 ? 0 : currentIndex + 1;
        message.extra.media_index = newIndex >= media.length ? 0 : newIndex;
    }

    await saveChatConditional();
    appendMediaToMessage(message, element);
}

export function initChatUtilities() {
    $(document).on('click', '.mes_hide', async function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        await hideChatMessageRange(messageId, messageId, false);
    });

    $(document).on('click', '.mes_unhide', async function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        await hideChatMessageRange(messageId, messageId, true);
    });

    $(document).on('click', '.mes_file_delete', async function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        const fileBlock = $(this).closest('.mes_file_container');
        const fileIndex = Number(fileBlock.attr('data-index'));
        await deleteMessageFile(messageBlock, messageId, fileIndex);
    });

    $(document).on('click', '.mes_file_open', async function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        const fileBlock = $(this).closest('.mes_file_container');
        const fileIndex = Number(fileBlock.attr('data-index'));
        await viewMessageFile(messageId, fileIndex);
    });

    $(document).on('click', '.assistant_note_export', async function (_e) {
        /** @type {ChatHeader} */
        const chatHeader = {
            chat_metadata: chat_metadata,
            user_name: 'unused',
            character_name: 'unused',
        };
        const chatToSave = [
            chatHeader,
            ...chat.filter(x => x?.extra?.type !== system_message_types.ASSISTANT_NOTE),
        ];

        download(chatToSave.map((m) => JSON.stringify(m)).join('\n'), `Assistant - ${humanizedDateTime()}.jsonl`, 'application/json');
    });

    $(document).on('click', '.assistant_note_import', async function () {
        const importFile = async () => {
            const file = fileInput.files[0];
            if (!file) {
                return;
            }

            try {
                const text = await getFileText(file);
                const lines = text.split('\n').filter(line => line.trim() !== '');
                const messages = lines.map(line => JSON.parse(line));
                const metadata = messages.shift()?.chat_metadata || {};
                messages.unshift(getSystemMessageByType(system_message_types.ASSISTANT_NOTE));
                await clearChat();
                chat.splice(0, chat.length, ...messages);
                updateChatMetadata(metadata, true);
                await printMessages();
            } catch (error) {
                console.error('Error importing assistant chat:', error);
                toastr.error(t`It's either corrupted or not a valid JSONL file.`, t`Failed to import chat`);
            }
        };
        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = '.jsonl';
        fileInput.addEventListener('change', importFile);
        fileInput.click();
    });

    const fileInput = document.getElementById('file_form_input');

    // Do not change. #attachFile is added by extension.
    $(document).on('click', '#attachFile', function () {
        if (!(fileInput instanceof HTMLInputElement)) return;
        const $fileInput = $(fileInput);

        // Preserve existing files in DataTransfer
        const dataTransfer = new DataTransfer();
        for (const file of fileInput.files) {
            dataTransfer.items.add(file);
        }

        $fileInput.off('change').on('change', async () => {
            for (const file of fileInput.files) {
                if (!Array.from(dataTransfer.files).some(f => isSameFile(f, file))) {
                    dataTransfer.items.add(file);
                }
            }

            fileInput.files = dataTransfer.files;
            await onFileAttach(fileInput.files);
        });

        $fileInput.trigger('click');
    });

    // Do not change. #manageAttachments is added by extension.
    $(document).on('click', '#manageAttachments', function () {
        openAttachmentManager();
    });

    $(document).on('click', '.mes_embed', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        embedMessageFile(messageId, messageBlock);
    });

    $(document).on('click', '.mes_second_image', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        assignSquareImage(messageId, messageBlock, 2);
    });

    $(document).on('click', '.mes_change_title', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        changeMessageTitle(messageId, messageBlock);
    });

    $(document).on('click', '.mes_change_quotes', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        changeMessageQuotes(messageId, messageBlock);
    });

    $(document).on('click', '.mes_reverse_translation', function (event) {
        // detect if shift key is held
        const changeAll = event.shiftKey;
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        reverseTranslationTags(messageId, messageBlock, changeAll);
    });

    $(document).on('click', '.mes_copy_images', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        copyMessageImages(messageId, messageBlock);
    });

    $(document).on('click', '.mes_flip_first_third', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        flipMessageImages(messageId, messageBlock);
    });

    $(document).on('click', '.mes_portrait_image', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        assignPortraitImage(messageId, messageBlock);
    });

    $(document).on('click', '.mes_third_image', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        assignSquareImage(messageId, messageBlock, 4);
    });

    $(document).on('click', '.mes_flip_second_fourth', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        flipSquareImages(messageId, messageBlock);
    });

    $(document).on('click', '.mes_flip_horizontally', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        flipImagesHorizontally(messageId, messageBlock);
    });

    $(document).on('click', '.mes_image_swapper', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        openImageSwapper(messageId, messageBlock);
    });

    $(document).on('click', '.mes_image_recropper', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        openImageRecropper(messageId, messageBlock);
    });

    $(document).on('click', '.mes_image_mirroring', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        openImageMirroring(messageId, messageBlock);
    });

    $(document).on('click', '.mes_fourth_image', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        assignSquareImage(messageId, messageBlock, 5);
    });

    $(document).on('click', '.mes_override_avatar', function () {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        overrideMessageAvatar(messageId, messageBlock);
    });

    $(document).on('click', '.secondAvatarImage', function () {
        if (confirm('Remove second image?')) {
            const messageBlock = $(this).closest('.mes');
            const messageId = Number(messageBlock.attr('mesid'));
            removeSecondImage(messageId, messageBlock);
        }
    });

    $(document).on('click', '.portraitImage', function () {
        if (confirm('Remove portrait image?')) {
            const messageBlock = $(this).closest('.mes');
            const messageId = Number(messageBlock.attr('mesid'));
            removePortraitImage(messageId, messageBlock);
        }
    });

    $(document).on('click', '.thirdAvatarImage', function () {
        if (confirm('Remove third image?')) {
            const messageBlock = $(this).closest('.mes');
            const messageId = Number(messageBlock.attr('mesid'));
            removeSquareImage(messageId, messageBlock, 4);
        }
    });

    $(document).on('click', '.fourthAvatarImage', function () {
        if (confirm('Remove fourth image?')) {
            const messageBlock = $(this).closest('.mes');
            const messageId = Number(messageBlock.attr('mesid'));
            removeSquareImage(messageId, messageBlock, 5);
        }
    });

    $(document).on('click', '.editor_maximize', async function (e) {
        e.preventDefault();
        e.stopPropagation();

        const broId = $(this).attr('data-for');
        const bro = $(`#${broId}`);
        const contentEditable = bro.is('[contenteditable]');
        const withTab = $(this).attr('data-tab');

        if (!bro.length) {
            console.error('Could not find editor with id', broId);
            return;
        }

        const wrapper = document.createElement('div');
        wrapper.classList.add('height100p', 'wide100p', 'flex-container');
        wrapper.classList.add('flexFlowColumn', 'justifyCenter', 'alignitemscenter');
        const textarea = document.createElement('textarea');
        textarea.dataset.for = broId;
        if (bro[0].dataset.macros !== undefined) {
            textarea.dataset.macros = bro[0].dataset.macros;
            textarea.dataset.macrosAutocomplete = 'always'; // Always show autocomplete in expanded editor
            textarea.dataset.macrosAutocompleteStyle = 'expanded'; // Use expanded autocomplete style
        }
        textarea.value = String(contentEditable ? bro[0].innerText : bro.val());
        textarea.classList.add('height100p', 'wide100p', 'maximized_textarea');
        bro.hasClass('monospace') && textarea.classList.add('monospace');
        bro.hasClass('mdHotkeys') && textarea.classList.add('mdHotkeys');
        textarea.addEventListener('input', function () {
            if (contentEditable) {
                bro[0].innerText = textarea.value;
                bro.trigger('input');
            } else {
                bro.val(textarea.value).trigger('input');
            }
        });
        wrapper.appendChild(textarea);

        if (withTab) {
            textarea.addEventListener('keydown', (evt) => {
                if (evt.key == 'Tab' && !evt.shiftKey && !evt.ctrlKey && !evt.altKey) {
                    evt.preventDefault();
                    const start = textarea.selectionStart;
                    const end = textarea.selectionEnd;
                    if (end - start > 0 && textarea.value.substring(start, end).includes('\n')) {
                        const lineStart = textarea.value.lastIndexOf('\n', start);
                        const count = textarea.value.substring(lineStart, end).split('\n').length - 1;
                        textarea.value = `${textarea.value.substring(0, lineStart)}${textarea.value.substring(lineStart, end).replace(/\n/g, '\n\t')}${textarea.value.substring(end)}`;
                        textarea.selectionStart = start + 1;
                        textarea.selectionEnd = end + count;
                    } else {
                        textarea.value = `${textarea.value.substring(0, start)}\t${textarea.value.substring(end)}`;
                        textarea.selectionStart = start + 1;
                        textarea.selectionEnd = end + 1;
                    }
                } else if (evt.key == 'Tab' && evt.shiftKey && !evt.ctrlKey && !evt.altKey) {
                    evt.preventDefault();
                    const start = textarea.selectionStart;
                    const end = textarea.selectionEnd;
                    const lineStart = textarea.value.lastIndexOf('\n', start);
                    const count = textarea.value.substring(lineStart, end).split('\n\t').length - 1;
                    textarea.value = `${textarea.value.substring(0, lineStart)}${textarea.value.substring(lineStart, end).replace(/\n\t/g, '\n')}${textarea.value.substring(end)}`;
                    textarea.selectionStart = start - 1;
                    textarea.selectionEnd = end - count;
                }
            });
        }

        await callGenericPopup(wrapper, POPUP_TYPE.TEXT, '', { wide: true, large: true });
    });

    $(document).on('dblclick', 'body .mes .mes_text, body .mes .mes_reasoning', function (event) {
        if (!power_user.click_to_edit) return;
        //if (window.getSelection().toString()) return;
        if ($('.edit_textarea').length) return;
        const messageBlock = $(this).closest('.mes');
        if (messageBlock.hasClass('last_mes') && (document.body.dataset.generating === 'true' || document.body.dataset.swiping === 'true')) return;
        messageBlock.find('.mes_edit').trigger('click');
        if ($(event.target).closest('.mes_reasoning').length) {
            $('.reasoning_edit_textarea').trigger('focus');
        }
    });

    $(document).on('click', '.open_media_overrides', openExternalMediaOverridesDialog);
    $(document).on('input', '#forbid_media_override_allowed', function () {
        const entityId = getCurrentEntityId();
        if (!entityId) return;
        power_user.external_media_allowed_overrides.push(entityId);
        power_user.external_media_forbidden_overrides = power_user.external_media_forbidden_overrides.filter((v) => v !== entityId);
        saveSettingsDebounced();
        reloadCurrentChat();
    });
    $(document).on('input', '#forbid_media_override_forbidden', function () {
        const entityId = getCurrentEntityId();
        if (!entityId) return;
        power_user.external_media_forbidden_overrides.push(entityId);
        power_user.external_media_allowed_overrides = power_user.external_media_allowed_overrides.filter((v) => v !== entityId);
        saveSettingsDebounced();
        reloadCurrentChat();
    });
    $(document).on('input', '#forbid_media_override_global', function () {
        const entityId = getCurrentEntityId();
        if (!entityId) return;
        power_user.external_media_allowed_overrides = power_user.external_media_allowed_overrides.filter((v) => v !== entityId);
        power_user.external_media_forbidden_overrides = power_user.external_media_forbidden_overrides.filter((v) => v !== entityId);
        saveSettingsDebounced();
        reloadCurrentChat();
    });

    $('#creators_note_styles_button').on('click', function (e) {
        e.stopPropagation();
        openGlobalStylesPreferenceDialog();
    });

    /**
     * Returns information about the closest media container.
     * @returns {MediaContainerInfo} Information about the media container
     * @typedef {object} MediaContainerInfo
     * @property {JQuery<HTMLElement>} messageBlock The closest message block
     * @property {number} messageId The message ID
     * @property {JQuery<HTMLElement>} mediaBlock The closest media container block
     * @property {number} mediaIndex The media index within the message
     */
    function getMediaContainerInfo(containerClass = '.mes_media_container') {
        const messageBlock = $(this).closest('.mes');
        const messageId = Number(messageBlock.attr('mesid'));
        const mediaBlock = $(this).closest(containerClass);
        const mediaIndex = Number(mediaBlock.attr('data-index'));
        return { messageBlock, messageId, mediaBlock, mediaIndex };
    }
    chatElement.on('click', '.mes_img', async function () {
        const { messageId, mediaIndex } = getMediaContainerInfo.call(this);
        expandMessageMedia(messageId, mediaIndex);
    });
    chatElement.on('click', '.mes_media_enlarge', async function () {
        const { messageId, mediaIndex } = getMediaContainerInfo.call(this);
        expandMessageMedia(messageId, mediaIndex).click();
    });
    chatElement.on('click', '.mes_media_delete', async function () {
        const { messageId, mediaIndex, messageBlock } = getMediaContainerInfo.call(this);
        await deleteMessageMedia(messageId, mediaIndex, messageBlock);
    });
    chatElement.on('click', '.mes_media_list', async function () {
        const { messageId, messageBlock } = getMediaContainerInfo.call(this);
        await switchMessageMediaDisplay(messageId, messageBlock, MEDIA_DISPLAY.GALLERY);
    });
    chatElement.on('click', '.mes_media_gallery', async function () {
        const { messageId, messageBlock } = getMediaContainerInfo.call(this);
        await switchMessageMediaDisplay(messageId, messageBlock, MEDIA_DISPLAY.LIST);
    });
    chatElement.on('click', '.mes_img_swipe_left', async function () {
        const { messageId, messageBlock } = getMediaContainerInfo.call(this);
        await onImageSwiped(messageId, messageBlock, SWIPE_DIRECTION.LEFT);
    });
    chatElement.on('click', '.mes_img_swipe_right', async function () {
        const { messageId, messageBlock } = getMediaContainerInfo.call(this);
        await onImageSwiped(messageId, messageBlock, SWIPE_DIRECTION.RIGHT);
    });

    $('#file_form').on('reset', function () {
        $('#file_form').addClass('displayNone');
    });

    document.getElementById('send_textarea').addEventListener('paste', async function (event) {
        if (event.clipboardData.files.length === 0) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();

        await attachFiles(Array.from(event.clipboardData.files));
    });

    new DragAndDropHandler('#form_sheld', async (files) => {
        await attachFiles(files);
    });

    eventSource.on(event_types.CHAT_CHANGED, checkForCreatorNotesStyles);
}
