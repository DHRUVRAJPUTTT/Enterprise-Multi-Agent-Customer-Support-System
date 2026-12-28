#initially testing config.py

from app.config import settings
# now testing db.py 
from app.db import init
from app.services.llm import respond
#print("AWS Access Key ID:", settings.aws_access_key_id)
#print("AWS Bedrock embed model:", settings.bedrock_embed_model)
# In CLI got contents from .env file and printed the values of aws_access_key_id and bedrock_embed_model.
# This confirms that the config.py is working correctly and loading environment variables as expected.

#init() #testing db 

#testing the bedrock client and llm.py
from app.services.aws_client import bedrock_runtime_client
output = respond("You are a helpful assistant.", "What is the capital of France?")
print("Response from LLM:", output)