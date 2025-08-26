# PST/MBOX Email Indexer for Qdrant

This Node.js script indexes emails and attachments from PST or MBOX files into a Qdrant vector database using Google Gemini text-embedding-004. It's designed for building RAG (Retrieval-Augmented Generation) applications with Gemini-2.0-Flash.

## Features

- **MBOX Support**: Processes MBOX files created with `readpst -tea`
- **Intelligent Chunking**: Splits email content into semantic chunks
- **Rich Metadata**: Stores comprehensive email metadata in Qdrant payload
- **Attachment Processing**: Extracts text from PDFs, Office documents, and other files
- **Progress Tracking**: Real-time progress bar with resumable processing
- **Gemini Integration**: Uses text-embedding-004 for high-quality embeddings
- **Markdown Conversion**: Converts HTML emails to markdown format

## Prerequisites

1. **Qdrant Database**: Running Qdrant instance
2. **Google Gemini API**: API key for embeddings
3. **PST Utils** (optional): For PST to MBOX conversion
   ```bash
   sudo apt-get install pst-utils
   ```

## Installation

```bash
npm install
```

## Configuration

Create a `.env` file in the project root:

```env
QDRANT_URL=http://localhost:6333
QDRANT_API_KEY=your_qdrant_api_key
QDRANT_COLLECTION_NAME=your_collection_name
GOOGLE_API_KEY=your_google_api_key
GEMINI_API_KEY=your_google_api_key
```

## Usage

### Converting PST to MBOX

First, convert your PST file to MBOX format:

```bash
readpst -tea -o /path/to/output/ /path/to/your/file.pst
```

This creates an MBOX file that the script can process.

### Running the Indexer

```bash
# Process MBOX file
node index.js /path/to/your/mailbox.mbox

# The script auto-detects MBOX format
node index.js /path/to/extracted/mailbox
```

## Data Structure

Each indexed chunk is stored in Qdrant with the following payload structure:

### Email Chunks
```json
{
  "messageId": "unique-message-id",
  "subject": "Email Subject",
  "sender": "sender@example.com",
  "recipients": "recipient@example.com",
  "sentDate": "2023-01-01T10:00:00Z",
  "receivedDate": "2023-01-01T10:00:00Z",
  "hasAttachments": true,
  "importance": "Normal",
  "messageClass": "IPM.Note",
  "conversationTopic": "Email Subject",
  "type": "email",
  "text": "Markdown formatted email content chunk...",
  "chunkIndex": 0,
  "totalChunks": 3,
  "chunkId": "email_123_chunk_0"
}
```

### Attachment Chunks
```json
{
  "messageId": "unique-message-id",
  "subject": "Email Subject",
  "sender": "sender@example.com",
  "sentDate": "2023-01-01T10:00:00Z",
  "attachmentName": "document.pdf",
  "attachmentSize": 1024576,
  "attachmentMimeType": "application/pdf",
  "type": "attachment",
  "text": "Extracted text content from attachment...",
  "chunkIndex": 0,
  "totalChunks": 5,
  "chunkId": "attachment_123_chunk_0"
}
```

## Supported Attachment Types

- **PDF**: `.pdf` files
- **Microsoft Word**: `.docx` files  
- **Microsoft Excel**: `.xlsx` files
- **Microsoft PowerPoint**: `.pptx` files
- **Text Files**: `.txt`, `.md`, etc.

## Resumable Processing

The script automatically saves progress in `progress.json`. If interrupted, it will resume from where it left off when restarted with the same file.

## Chunking Strategy

- **Chunk Size**: 1000 characters per chunk
- **Overlap**: 200 characters between chunks
- **Smart Splitting**: Attempts to break at sentence boundaries
- **HTML to Markdown**: Converts HTML emails to clean markdown

## Search Optimization

The metadata structure is optimized for various search scenarios:

- **Email-specific searches**: Filter by sender, subject, date range
- **Content-type searches**: Filter by email vs attachment
- **Attachment searches**: Filter by file type, size, name
- **Conversation searches**: Group by message threads

## Example RAG Query

```javascript
// Search for emails about "project status" from specific sender
const searchResults = await qdrantClient.search(collectionName, {
  vector: await generateEmbedding("project status update"),
  filter: {
    must: [
      { key: "type", match: { value: "email" } },
      { key: "sender", match: { value: "manager@company.com" } }
    ]
  },
  limit: 10
});
```

## Error Handling

- **Rate Limiting**: Built-in delays to respect API limits
- **Attachment Failures**: Gracefully handles unsupported file types
- **Parsing Errors**: Continues processing even if individual emails fail
- **Network Issues**: Retries embedding generation on temporary failures

## Performance

- **Embedding Batching**: Processes one chunk at a time to avoid rate limits
- **Memory Efficient**: Streams large MBOX files
- **Progress Persistence**: Maintains state across restarts
- **Concurrent Processing**: Processes email content and attachments in sequence

## Troubleshooting

### Common Issues

1. **MBOX Not Found**: Ensure the MBOX file path is correct
2. **Qdrant Connection**: Verify Qdrant URL and API key
3. **Gemini API**: Check your Google API key and quotas
4. **Large Files**: For very large MBOX files, ensure sufficient disk space

### Logs

The script provides detailed logging:
- Progress bar with current email being processed
- Error messages for failed emails/attachments
- Summary statistics upon completion

## Contributing

Feel free to submit issues and pull requests to improve the indexer.

## License

ISC
