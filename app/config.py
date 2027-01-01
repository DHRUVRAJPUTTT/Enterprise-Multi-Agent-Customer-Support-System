
# Load Environment Variables with Pydantic Settings
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):

    # AWS Bedrock (kept as optional fallback)
    aws_access_key_id: str = ''
    aws_secret_access_key: str = ''
    aws_session_token: str = ''
    aws_region: str = 'ap-south-1'
    bedrock_chat_model: str = 'amazon.nova-lite-v1:0'
    bedrock_embed_model: str = 'amazon.titan-embed-text-v2:0'

    # Google Gemini
    gemini_api_key: str = ''
    gemini_chat_model: str = 'gemini-3.5-flash-lite'
    gemini_embed_model: str = 'gemini-embedding-001'
    gemini_embed_dimensions: int = 768

    # Pinecone
    pinecone_api_key: str = ''
    pinecone_index: str = 'enterprise-multi-agent-gemini'
    pinecone_cloud: str = 'aws'
    pinecone_region: str = 'us-east-1'

    # PostgreSQL
    database_url: str = ''

    # Rius Observability
    rius_api_key: str = ''
    rius_service_name: str = 'enterprise-multi-agent'
    rius_capture_content: bool = False

    # NeMo Guardrails
    enable_nemo: bool = True

    model_config = SettingsConfigDict(
        env_file='.env',
        extra='ignore'
    )


settings = Settings()
