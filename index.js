require('dotenv').config();
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cliProgress = require('cli-progress');
const { QdrantClient } = require('@qdrant/js-client-rest');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const officeParser = require('officeparser');
const TurndownService = require('turndown');
const low = require('lowdb');
const FileSync = require('lowdb/adapters/FileSync');
const mime = require('mime-types');
const cheerio = require('cheerio');
const { simpleParser } = require('mailparser');
const { v4: uuidv4 } = require('uuid');

class PSTIndexer {
    constructor() {
        this.qdrantClient = new QdrantClient({
            url: process.env.QDRANT_URL,
            apiKey: process.env.QDRANT_API_KEY
        });
        
        this.collectionName = process.env.QDRANT_COLLECTION_NAME;
        this.geminiApiKey = process.env.GEMINI_API_KEY;
        
        // Configure TurndownService for better markdown conversion
        this.turndownService = new TurndownService({
            headingStyle: 'atx',
            hr: '---',
            bulletListMarker: '-',
            codeBlockStyle: 'fenced',
            emDelimiter: '*'
        });
        
        // Add custom rules for better conversion
        this.turndownService.addRule('preserveLineBreaks', {
            filter: 'br',
            replacement: () => '\n'
        });
        
        this.turndownService.addRule('tables', {
            filter: 'table',
            replacement: (content) => '\n' + content + '\n'
        });
        
        // Progress tracking
        this.progressBar = null;
        this.processedIds = new Set();
        
        // Chunking settings - smaller sizes to avoid API token limits
        this.chunkSize = 800; // characters per chunk (reduced for API limits)
        this.chunkOverlap = 0.2; // 20% overlap
        this.maxChunkSize = 1000; // Maximum chunk size before forced split
        this.minChunkSize = 50; // Minimum meaningful chunk size
        
        this.initializeProgressDB();
    }

    initializeProgressDB() {
        const adapter = new FileSync('progress.json');
        this.progressDB = low(adapter);
        
        // Set default data
        this.progressDB.defaults({
            processedEmails: [],
            processedAttachments: [],
            lastProcessedTime: null
        }).write();
    }

    async ensureCollection() {
        try {
            await this.qdrantClient.getCollection(this.collectionName);
            console.log(`Collection '${this.collectionName}' already exists.`);
        } catch (error) {
            console.log(`Creating collection '${this.collectionName}'...`);
            await this.qdrantClient.createCollection(this.collectionName, {
                vectors: {
                    size: 768, // text-embedding-004 dimension
                    distance: 'Cosine'
                }
            });
        }
    }

    async generateEmbedding(text) {
        // Retry logic for API calls
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                // Limit text length to avoid API token limits (text-embedding-004 has ~2048 token limit)
                const limitedText = text.length > 1500 ? text.substring(0, 1500) : text;
                
                // Skip very short texts
                if (limitedText.trim().length < 10) {
                    console.warn('Text too short for embedding, skipping...');
                    return null;
                }
                
                const response = await axios.post(
                    `https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent?key=${this.geminiApiKey}`,
                    {
                        model: "models/text-embedding-004",
                        content: {
                            parts: [{ text: limitedText }]
                        }
                    },
                    {
                        timeout: 30000, // 30 second timeout
                        headers: {
                            'Content-Type': 'application/json'
                        }
                    }
                );
                return response.data.embedding.values;
            } catch (error) {
                console.error(`Error generating embedding (attempt ${attempt}):`, error.message);
                if (attempt < 3) {
                    // Exponential backoff
                    await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
                } else {
                    throw error;
                }
            }
        }
    }

    async intelligentChunkSplit(text) {
        // Convert any remaining HTML to markdown first
        const markdownText = await this.ensureMarkdown(text);
        
        // Clean and normalize text
        let cleanText = markdownText.replace(/\s+/g, ' ').trim();
        
        // Prevent issues with very long texts
        if (cleanText.length > 100000) {
            cleanText = cleanText.substring(0, 100000);
        }
        
        if (cleanText.length <= this.chunkSize) {
            return [cleanText];
        }

        return this.recursiveChunkSplit(cleanText);
    }

    async ensureMarkdown(text) {
        // Check if text contains HTML tags
        if (/<[^>]+>/g.test(text)) {
            return await this.convertHtmlToMarkdown(text);
        }
        return text;
    }

    recursiveChunkSplit(text, depth = 0) {
        const maxDepth = 5; // Prevent infinite recursion
        
        if (text.length <= this.chunkSize || depth >= maxDepth) {
            return text.length >= this.minChunkSize ? [text.trim()] : [];
        }

        const chunks = [];
        const overlapSize = Math.floor(this.chunkSize * this.chunkOverlap);
        let startIndex = 0;

        while (startIndex < text.length) {
            let endIndex = Math.min(startIndex + this.chunkSize, text.length);
            
            // If this would be the last chunk and it's very small, merge with previous
            if (endIndex < text.length && text.length - endIndex < this.minChunkSize) {
                endIndex = text.length;
            }
            
            let chunk = text.substring(startIndex, endIndex);
            
            // Try to break at natural boundaries (in order of preference)
            if (endIndex < text.length && chunk.length > this.chunkSize * 0.7) {
                const boundaries = this.findNaturalBreakpoints(chunk, startIndex);
                
                if (boundaries.sentence > startIndex + this.chunkSize * 0.5) {
                    endIndex = boundaries.sentence;
                } else if (boundaries.paragraph > startIndex + this.chunkSize * 0.3) {
                    endIndex = boundaries.paragraph;
                } else if (boundaries.word > startIndex + this.chunkSize * 0.5) {
                    endIndex = boundaries.word;
                }
                
                chunk = text.substring(startIndex, endIndex);
            }
            
            chunk = chunk.trim();
            
            // If chunk is still too large, recursively split it
            if (chunk.length > this.maxChunkSize) {
                const subChunks = this.recursiveChunkSplit(chunk, depth + 1);
                chunks.push(...subChunks);
            } else if (chunk.length >= this.minChunkSize) {
                chunks.push(chunk);
            }
            
            // Calculate next start position with overlap
            const nextStart = endIndex - overlapSize;
            startIndex = Math.max(nextStart, startIndex + 1); // Ensure progress
            
            if (startIndex >= text.length) break;
        }

        return chunks.filter(chunk => chunk.length >= this.minChunkSize);
    }

    findNaturalBreakpoints(text, baseIndex) {
        const breakpoints = {
            sentence: baseIndex,
            paragraph: baseIndex,
            word: baseIndex
        };
        
        // Look for sentence endings (. ! ?)
        const sentencePattern = /[.!?]\s+/g;
        let match;
        while ((match = sentencePattern.exec(text)) !== null) {
            breakpoints.sentence = baseIndex + match.index + match[0].length;
        }
        
        // Look for paragraph breaks (double newlines or markdown headers)
        const paragraphPattern = /\n\s*\n|\n#+\s/g;
        while ((match = paragraphPattern.exec(text)) !== null) {
            breakpoints.paragraph = baseIndex + match.index;
        }
        
        // Look for word boundaries
        const wordPattern = /\s+/g;
        while ((match = wordPattern.exec(text)) !== null) {
            if (baseIndex + match.index > baseIndex + text.length * 0.7) {
                breakpoints.word = baseIndex + match.index;
            }
        }
        
        return breakpoints;
    }

    async extractTextFromAttachment(buffer, filename) {
        const mimeType = mime.lookup(filename) || '';
        console.log(`Extracting text from ${filename} (${mimeType})`);
        
        try {
            let extractedText = '';
            
            // Handle images with Gemini Vision API
            if (mimeType.startsWith('image/') || this.isImageFile(filename)) {
                console.log('Processing image file with Gemini Vision API...');
                extractedText = await this.describeImageWithGemini(buffer, mimeType, filename);
            } else if (mimeType === 'application/pdf' || filename.toLowerCase().endsWith('.pdf')) {
                console.log('Processing PDF file...');
                const data = await pdfParse(buffer);
                extractedText = data.text;
            } else if (mimeType.includes('wordprocessingml') || 
                       mimeType.includes('word') || 
                       filename.endsWith('.docx') || 
                       filename.endsWith('.doc')) {
                console.log('Processing Word document...');
                const result = await mammoth.extractRawText({ buffer });
                extractedText = result.value;
            } else if (mimeType.includes('spreadsheetml') || 
                       mimeType.includes('excel') || 
                       filename.endsWith('.xlsx') || 
                       filename.endsWith('.xls')) {
                console.log('Processing Excel document...');
                extractedText = await officeParser.parseOfficeAsync(buffer);
            } else if (mimeType.includes('presentationml') || 
                       mimeType.includes('powerpoint') || 
                       filename.endsWith('.pptx') || 
                       filename.endsWith('.ppt')) {
                console.log('Processing PowerPoint document...');
                extractedText = await officeParser.parseOfficeAsync(buffer);
            } else if (mimeType.startsWith('text/') || 
                       filename.endsWith('.txt') || 
                       filename.endsWith('.md') || 
                       filename.endsWith('.csv')) {
                console.log('Processing text file...');
                extractedText = buffer.toString('utf-8');
            } else if (filename.endsWith('.rtf')) {
                console.log('Processing RTF file...');
                // Basic RTF text extraction
                const rtfText = buffer.toString('utf-8');
                extractedText = rtfText.replace(/\\[a-z]+\d*\s?/g, '').replace(/[{}]/g, '');
            } else {
                console.log(`Unsupported file type: ${mimeType} for ${filename}`);
                return null;
            }
            
            if (!extractedText || extractedText.trim().length === 0) {
                console.warn(`No text extracted from ${filename}`);
                return null;
            }
            
            console.log(`Successfully extracted ${extractedText.length} characters from ${filename}`);
            
            // Convert any HTML content to markdown
            return await this.ensureMarkdown(extractedText);
            
        } catch (error) {
            console.error(`Failed to extract text from ${filename}: ${error.message}`);
            return null;
        }
    }

    isImageFile(filename) {
        const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tiff', '.svg'];
        return imageExtensions.some(ext => filename.toLowerCase().endsWith(ext));
    }

    async describeImageWithGemini(buffer, mimeType, filename) {
        // Retry logic for vision API
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                // Convert buffer to base64
                const base64Image = buffer.toString('base64');
                
                // Check image size (Gemini has limits on image size)
                if (buffer.length > 4 * 1024 * 1024) { // 4MB limit
                    console.warn(`Image ${filename} is too large (${buffer.length} bytes), skipping vision analysis`);
                    return `[IMAGE: ${filename}] - Large image file (${mimeType || 'unknown format'}) - Size: ${Math.round(buffer.length / 1024)} KB`;
                }
                
                // Determine the correct MIME type for Gemini
                let geminiMimeType = mimeType;
                if (!geminiMimeType || geminiMimeType === 'application/octet-stream') {
                    // Fallback MIME type detection based on filename
                    if (filename.toLowerCase().endsWith('.jpg') || filename.toLowerCase().endsWith('.jpeg')) {
                        geminiMimeType = 'image/jpeg';
                    } else if (filename.toLowerCase().endsWith('.png')) {
                        geminiMimeType = 'image/png';
                    } else if (filename.toLowerCase().endsWith('.gif')) {
                        geminiMimeType = 'image/gif';
                    } else if (filename.toLowerCase().endsWith('.webp')) {
                        geminiMimeType = 'image/webp';
                    } else {
                        geminiMimeType = 'image/jpeg'; // Default fallback
                    }
                }

                console.log(`Describing image ${filename} with Gemini Vision API (${geminiMimeType}) - attempt ${attempt}`);

                const response = await axios.post(
                    `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${this.geminiApiKey}`,
                    {
                        contents: [{
                            parts: [
                                {
                                    text: `Please provide a detailed description of this image. Include:
1. What objects, people, or scenes are visible
2. Any text that appears in the image (OCR)
3. The context and setting
4. Colors, composition, and visual elements
5. Any relevant details that would help someone understand the content

Format the response as clear, searchable text that would be useful for document indexing and search.`
                                },
                                {
                                    inline_data: {
                                        mime_type: geminiMimeType,
                                        data: base64Image
                                    }
                                }
                            ]
                        }]
                    },
                    {
                        timeout: 60000, // 60 second timeout for vision API
                        headers: {
                            'Content-Type': 'application/json'
                        }
                    }
                );

                if (response.data?.candidates?.[0]?.content?.parts?.[0]?.text) {
                    const description = response.data.candidates[0].content.parts[0].text;
                    console.log(`Generated description for ${filename}: ${description.substring(0, 200)}...`);
                    
                    // Add metadata about the image to the description
                    const enhancedDescription = `[IMAGE: ${filename}]\n\n${description}\n\n[Original filename: ${filename}, Type: ${geminiMimeType}, Size: ${Math.round(buffer.length / 1024)} KB]`;
                    return enhancedDescription;
                } else {
                    console.warn(`No description generated for image ${filename} on attempt ${attempt}`);
                    if (attempt === 3) {
                        return `[IMAGE: ${filename}] - Image file (${geminiMimeType}) - Description not available after ${attempt} attempts`;
                    }
                }

            } catch (error) {
                console.error(`Error describing image ${filename} with Gemini Vision API (attempt ${attempt}):`, error.message);
                
                if (attempt < 3) {
                    // Exponential backoff for retries
                    const delay = 2000 * attempt; // 2s, 4s, 6s
                    console.log(`Retrying image description in ${delay}ms...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                } else {
                    // Final fallback description
                    return `[IMAGE: ${filename}] - Image file (${mimeType || 'unknown format'}, ${Math.round(buffer.length / 1024)} KB) - Unable to generate description: ${error.message}`;
                }
            }
        }
    }

    async convertHtmlToMarkdown(htmlContent) {
        if (!htmlContent) return '';
        
        try {
            // Clean up HTML first
            const $ = cheerio.load(htmlContent);
            
            // Remove unwanted elements
            $('script, style, meta, link').remove();
            
            // Process base64 embedded images
            const base64ImagePromises = [];
            $('img').each((index, element) => {
                const src = $(element).attr('src');
                if (src && src.startsWith('data:image/')) {
                    const promise = this.processBase64Image(src, index).then(description => {
                        $(element).replaceWith(`\n\n[IMAGE DESCRIPTION: ${description}]\n\n`);
                    }).catch(error => {
                        console.warn(`Failed to process base64 image ${index}:`, error.message);
                        $(element).replaceWith(`\n\n[IMAGE: Base64 embedded image - processing failed]\n\n`);
                    });
                    base64ImagePromises.push(promise);
                }
            });
            
            // Wait for all base64 image processing to complete
            if (base64ImagePromises.length > 0) {
                console.log(`Processing ${base64ImagePromises.length} base64 embedded images...`);
                await Promise.all(base64ImagePromises);
            }
            
            // Convert some HTML structures to better markdown
            $('br').replaceWith('\n');
            $('hr').replaceWith('\n---\n');
            
            // Handle tables better
            $('table').each(function() {
                $(this).prepend('\n').append('\n');
            });
            
            const cleanHtml = $.html();
            const markdown = this.turndownService.turndown(cleanHtml);
            
            // Clean up the markdown
            return markdown
                .replace(/\n\s*\n\s*\n/g, '\n\n') // Remove excessive newlines
                .replace(/^\s+|\s+$/g, '') // Trim whitespace
                .replace(/\\\[/g, '[') // Fix escaped brackets
                .replace(/\\\]/g, ']');
                
        } catch (error) {
            console.warn('Error converting HTML to markdown:', error.message);
            return htmlContent.replace(/<[^>]+>/g, ''); // Fallback: strip HTML tags
        }
    }

    formatAllRecipients(parsed) {
        const recipients = [];
        
        // Add TO recipients
        if (parsed.to && Array.isArray(parsed.to)) {
            recipients.push(...parsed.to.map(addr => addr.text || addr.address));
        } else if (parsed.to?.text) {
            recipients.push(parsed.to.text);
        }
        
        // Add CC recipients
        if (parsed.cc && Array.isArray(parsed.cc)) {
            recipients.push(...parsed.cc.map(addr => `CC: ${addr.text || addr.address}`));
        } else if (parsed.cc?.text) {
            recipients.push(`CC: ${parsed.cc.text}`);
        }
        
        // Add BCC recipients
        if (parsed.bcc && Array.isArray(parsed.bcc)) {
            recipients.push(...parsed.bcc.map(addr => `BCC: ${addr.text || addr.address}`));
        } else if (parsed.bcc?.text) {
            recipients.push(`BCC: ${parsed.bcc.text}`);
        }
        
        return recipients.join(', ') || '';
    }

    async processBase64Image(dataUri, imageIndex = 0) {
        try {
            // Extract the base64 data and mime type
            const matches = dataUri.match(/^data:([^;]+);base64,(.+)$/);
            if (!matches) {
                throw new Error('Invalid data URI format');
            }
            
            const mimeType = matches[1];
            const base64Data = matches[2];
            const buffer = Buffer.from(base64Data, 'base64');
            
            console.log(`Processing base64 embedded image ${imageIndex} (${mimeType}, ${Math.round(buffer.length / 1024)} KB)...`);
            
            // Use the existing Gemini Vision API to describe the image
            const description = await this.describeImageWithGemini(buffer, mimeType, `embedded_image_${imageIndex}`);
            
            return description || `Base64 embedded image (${mimeType}, ${Math.round(buffer.length / 1024)} KB)`;
            
        } catch (error) {
            console.warn(`Error processing base64 image:`, error.message);
            return `Base64 embedded image - processing failed: ${error.message}`;
        }
    }

    createEmailMetadata(email) {
        return {
            messageId: email.messageId || email.id || '',
            subject: email.subject || '',
            sender: email.sender || email.from || '',
            recipients: email.recipients || email.to || '',
            sentDate: email.sentDate || email.date || null,
            receivedDate: email.receivedDate || email.date || null,
            hasAttachments: email.hasAttachments || (email.attachments && email.attachments.length > 0),
            importance: email.importance || 'Normal',
            messageClass: email.messageClass || 'IPM.Note',
            conversationTopic: email.conversationTopic || email.subject || '',
            type: 'email'
        };
    }

    createAttachmentMetadata(email, attachment) {
        const filename = attachment.filename || attachment.name || 'unknown';
        const mimeType = attachment.contentType || mime.lookup(filename) || '';
        
        return {
            messageId: email.messageId || email.id || '',
            subject: email.subject || '',
            sender: email.sender || email.from || '',
            sentDate: email.sentDate || email.date || null,
            attachmentName: filename,
            attachmentSize: attachment.size || (attachment.content ? attachment.content.length : 0),
            attachmentMimeType: mimeType,
            attachmentContentId: attachment.contentId || '',
            attachmentDisposition: attachment.contentDisposition || '',
            isImage: mimeType.startsWith('image/') || this.isImageFile(filename),
            type: 'attachment'
        };
    }

    async indexEmailContent(email, emailMetadata) {
        const emailId = email.messageId || email.id || `email_${Date.now()}_${Math.random()}`;
        
        if (this.processedIds.has(emailId)) {
            return;
        }

        let textContent = '';
        
        // Extract text from email body and convert to markdown
        if (email.body) {
            textContent = await this.ensureMarkdown(email.body);
        } else if (email.bodyHtml) {
            textContent = await this.convertHtmlToMarkdown(email.bodyHtml);
        } else if (email.bodyText) {
            textContent = await this.ensureMarkdown(email.bodyText);
        }

        if (!textContent || textContent.trim().length < 10) {
            console.warn(`Email ${emailId} has no meaningful text content, skipping...`);
            return;
        }

        console.log(`Processing email ${emailId}: "${email.subject}" - ${textContent.length} characters`);

        const chunks = await this.intelligentChunkSplit(textContent);
        
        console.log(`Email ${emailId} split into ${chunks.length} chunks`);
        
        for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i];
            const chunkId = uuidv4(); // Generate UUID for Qdrant
            const originalChunkId = `${emailId}_chunk_${i}`; // Keep original for logging
            
            try {
                console.log(`Generating embedding for chunk ${originalChunkId} (${chunk.length} chars)...`);
                const embedding = await this.generateEmbedding(chunk);
                
                if (!embedding) {
                    console.warn(`Skipping chunk ${originalChunkId} - no embedding generated`);
                    continue;
                }
                
                console.log(`Generated embedding for ${originalChunkId}, inserting into Qdrant...`);
                
                const point = {
                    id: chunkId,
                    vector: embedding,
                    payload: {
                        ...emailMetadata,
                        text: chunk, // Markdown text content
                        chunkIndex: i,
                        totalChunks: chunks.length,
                        chunkId: originalChunkId
                    }
                };

                await this.qdrantClient.upsert(this.collectionName, {
                    wait: true,
                    points: [point]
                });
                
                console.log(`Successfully inserted chunk ${originalChunkId} into Qdrant`);

            } catch (error) {
                console.error(`Error indexing email chunk ${originalChunkId}:`, error.message);
            }
        }

        this.processedIds.add(emailId);
        this.progressDB.get('processedEmails').push(emailId).write();
    }

    async indexAttachment(email, attachment) {
        // Handle mailparser attachment structure
        const filename = attachment.filename || attachment.name || 'unknown';
        const attachmentId = `${email.messageId || email.id || 'unknown'}_${filename}`;
        
        if (this.processedIds.has(attachmentId)) {
            return;
        }

        // Check if attachment has content
        if (!attachment.content) {
            console.warn(`Attachment ${filename} has no content, skipping...`);
            return;
        }

        console.log(`Processing attachment: ${filename} (${attachment.contentType || 'unknown type'})`);

        const textContent = await this.extractTextFromAttachment(attachment.content, filename);
        
        if (!textContent || textContent.trim().length < 10) {
            console.warn(`No extractable text from attachment: ${filename}`);
            return;
        }

        console.log(`Extracted ${textContent.length} characters from ${filename}`);

        const attachmentMetadata = this.createAttachmentMetadata(email, attachment);
        const chunks = await this.intelligentChunkSplit(textContent);
        
        console.log(`Split ${filename} into ${chunks.length} chunks`);
        
        for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i];
            const chunkId = uuidv4(); // Generate UUID for Qdrant
            const originalChunkId = `${attachmentId}_chunk_${i}`; // Keep original for logging
            
            try {
                const embedding = await this.generateEmbedding(chunk);
                
                if (!embedding) {
                    console.warn(`Skipping attachment chunk ${originalChunkId} - no embedding generated`);
                    continue;
                }
                
                const point = {
                    id: chunkId,
                    vector: embedding,
                    payload: {
                        ...attachmentMetadata,
                        text: chunk, // Text content as markdown
                        chunkIndex: i,
                        totalChunks: chunks.length,
                        chunkId: originalChunkId
                    }
                };

                await this.qdrantClient.upsert(this.collectionName, {
                    wait: true,
                    points: [point]
                });

            } catch (error) {
                console.error(`Error indexing attachment chunk ${originalChunkId}:`, error.message);
            }
        }

        this.processedIds.add(attachmentId);
        this.progressDB.get('processedAttachments').push(attachmentId).write();
    }

    async countEmailsInMbox(mboxFilePath) {
        return new Promise((resolve, reject) => {
            const stream = fs.createReadStream(mboxFilePath, { encoding: 'utf8' });
            let buffer = '';
            let count = 0;
            
            stream.on('data', (chunk) => {
                buffer += chunk;
                const lines = buffer.split('\n');
                buffer = lines.pop();
                
                for (const line of lines) {
                    if (line.startsWith('From ')) {
                        count++;
                    }
                }
            });
            
            stream.on('end', () => resolve(count));
            stream.on('error', reject);
        });
    }

    async processEmailBlockImmediate(emailBlock, index) {
        try {
            // Find the end of the first line (From line) and start parsing from headers
            const firstNewlineIndex = emailBlock.indexOf('\n');
            if (firstNewlineIndex === -1) return;
            
            const emailContent = emailBlock.substring(firstNewlineIndex + 1);
            
            // Parse the email using mailparser
            const parsed = await simpleParser(emailContent);
            
            console.log(`Parsed email ${index}: Subject="${parsed.subject}", From="${parsed.from?.text}", TextLength=${parsed.text?.length || 0}, HTMLLength=${parsed.html?.length || 0}`);
            
            const email = {
                id: parsed.messageId || `email_${index}_${Date.now()}`,
                messageId: parsed.messageId || '',
                subject: parsed.subject || '',
                sender: parsed.from?.text || '',
                recipients: this.formatAllRecipients(parsed),
                sentDate: parsed.date || null,
                receivedDate: parsed.date || null,
                body: parsed.text || '',
                bodyHtml: parsed.html || '',
                attachments: parsed.attachments || []
            };
            
            this.progressBar.update(index, { 
                status: `Processing: ${email.subject?.substring(0, 50) || 'No subject'}...` 
            });
            
            const emailMetadata = this.createEmailMetadata(email);
            
            // Index email content immediately
            await this.indexEmailContent(email, emailMetadata);
            
            // Index attachments immediately
            if (email.attachments && email.attachments.length > 0) {
                console.log(`Email "${email.subject}" has ${email.attachments.length} attachments`);
                for (const attachment of email.attachments) {
                    console.log(`- Attachment: ${attachment.filename || attachment.name} (${attachment.contentType || 'unknown type'})`);
                    await this.indexAttachment(email, attachment);
                    
                    // Extra delay after processing images (vision API might have stricter rate limits)
                    const isImage = (attachment.contentType && attachment.contentType.startsWith('image/')) || 
                                   this.isImageFile(attachment.filename || attachment.name || '');
                    if (isImage) {
                        console.log('Adding extra delay after image processing...');
                        await new Promise(resolve => setTimeout(resolve, 2000)); // 2 second delay for images
                    }
                }
            }
            
            // Small delay to avoid rate limiting
            await new Promise(resolve => setTimeout(resolve, 500)); // Increased delay
            
            // Force garbage collection if available
            if (global.gc) {
                global.gc();
            }
            
        } catch (error) {
            console.error(`Error processing email block ${index}:`, error.message);
        }
    }

    async processMboxFile(mboxFilePath) {
        console.log(`Processing MBOX file: ${mboxFilePath}`);
        
        await this.ensureCollection();
        
        // Load previously processed items
        this.processedIds = new Set([
            ...this.progressDB.get('processedEmails').value(),
            ...this.progressDB.get('processedAttachments').value()
        ]);

        // First pass: count emails for progress bar
        const emailCount = await this.countEmailsInMbox(mboxFilePath);
        console.log(`Found ${emailCount} emails to process`);
        
        this.progressBar = new cliProgress.SingleBar({
            format: 'Progress |{bar}| {percentage}% | {value}/{total} | ETA: {eta}s | {status}',
            barCompleteChar: '\u2588',
            barIncompleteChar: '\u2591',
            hideCursor: true
        });
        
        this.progressBar.start(emailCount, 0, { status: 'Starting...' });
        
        return new Promise((resolve, reject) => {
            const stream = fs.createReadStream(mboxFilePath, { encoding: 'utf8' });
            let buffer = '';
            let processedCount = 0;
            let currentEmail = '';
            let inEmail = false;
            
            stream.on('data', (chunk) => {
                buffer += chunk;
                const lines = buffer.split('\n');
                buffer = lines.pop(); // Keep the incomplete line in buffer
                
                for (const line of lines) {
                    if (line.startsWith('From ') && inEmail) {
                        // Process the current email immediately
                        this.processEmailBlockImmediate(currentEmail, processedCount++)
                            .catch(error => console.error(`Error processing email ${processedCount}:`, error.message));
                        currentEmail = line + '\n';
                    } else if (line.startsWith('From ') && !inEmail) {
                        // Start of first email
                        inEmail = true;
                        currentEmail = line + '\n';
                    } else if (inEmail) {
                        currentEmail += line + '\n';
                    }
                }
            });
            
            stream.on('end', async () => {
                // Process the last email
                if (currentEmail.trim().length > 0) {
                    try {
                        await this.processEmailBlockImmediate(currentEmail, processedCount++);
                    } catch (error) {
                        console.error(`Error processing final email:`, error.message);
                    }
                }
                
                this.progressBar.update(emailCount, { status: 'Complete!' });
                this.progressBar.stop();
                
                this.progressDB.set('lastProcessedTime', new Date().toISOString()).write();
                
                console.log(`\nProcessing complete! Indexed ${this.processedIds.size} items.`);
                resolve();
            });
            
            stream.on('error', reject);
        });
    }
}

async function main() {
    const filePath = process.argv[2];
    
    if (!filePath) {
        console.error('Usage: node index.js <path-to-pst-or-mbox-file>');
        console.error('Examples:');
        console.error('  node index.js /path/to/mailbox.pst');
        console.error('  node index.js /path/to/mailbox.mbox');
        process.exit(1);
    }
    
    if (!fs.existsSync(filePath)) {
        console.error(`File not found: ${filePath}`);
        process.exit(1);
    }
    
    const indexer = new PSTIndexer();
    
    try {
        const fileExtension = path.extname(filePath).toLowerCase();
        
        if (fileExtension === '.mbox' || filePath.toLowerCase().includes('mbox')) {
            console.log('Detected MBOX format, processing...');
            await indexer.processMboxFile(filePath);
        } else if (fileExtension === '.pst') {
            console.log('Detected PST format, processing...');
            console.log('Note: For PST files, please convert to MBOX first using:');
            console.log(`readpst -tea "${filePath}"`);
            console.log('Then run this script on the resulting .mbox file');
            process.exit(1);
        } else {
            // Assume MBOX format if no clear extension
            console.log('No clear format detected, assuming MBOX format...');
            await indexer.processMboxFile(filePath);
        }
    } catch (error) {
        console.error('Error:', error.message);
        process.exit(1);
    }
}

if (require.main === module) {
    main();
}

module.exports = PSTIndexer;
